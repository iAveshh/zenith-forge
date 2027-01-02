import { createHash } from 'node:crypto';

/**
 * Reads the text output of a linter or a type checker. Text, not a format option: the command is usually a script of
 * the project. Anything not understood must never look like "no problems", so a doubt gives `readable: false`.
 */
export type Level = 'error' | 'warning';
export interface Problem { file: string; line: number | null; level: Level; message: string; rule: string | null }
export type Parsed = { readable: true; problems: Problem[] } | { readable: false; why: string };

const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-_])/g;

/** `path(line,col): error CODE: message` (tsc, MSBuild). */
const CODED = /^\s*(\S.*?)\((\d+)(?:,\d+)*\)\s*:\s*(error|warning)\s+([A-Za-z]+\d+)\s*:\s*(.*)$/;
/** MSBuild without a place: `CSC : error CS5001: ...`, `App.csproj : error NU1101: ...`. */
const NO_PLACE = /^\s*(\S.*?) : (error|warning) ([A-Za-z]+\d+)\s*:\s*(.*)$/;
/** tsc about the run itself. */
const NO_FILE = /^(error|warning) (TS\d+): (.*)$/;
const PROJECT = /\s\[[^\]]*proj[^\]]*\]$/;
/** `path(line,col): message`, without a level. */
const PAREN = /^([^\s|].*?\.\w+)\((\d+),\d+\): (.+)$/;
const TSC_PRETTY = /^(\S.*?):(\d+):\d+ - (error|warning) (TS\d+): (.*)$/;
const PYRIGHT = /^\s+(\S.*?):(\d+):\d+ - (error|warning|information): (.*)$/;
const ESLINT = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.*)$/;
/** `path:line:col: message`. The path has no colon (but a drive letter), so no address or time of day matches. */
const COLON = /^(?=\S)((?:[A-Za-z]:)?[^:|"']+\.[A-Za-z][A-Za-z0-9]*):(\d+)(?::\d+){0,3}: +(\S.*)$/;
/** ruff and clippy name the place below the message. */
const ARROW = /^\s*--> (.+?):(\d+):\d+\s*$/;
const RUFF_HEAD = /^(?:([A-Z]+\d+)(?: \[\*\])?|(invalid-syntax):) (.*)$/;
const CLIPPY_HEAD = /^(error|warning)(?:\[(\w+)\])?: (.*)$/;
const CLIPPY_LINT = /rust-clippy\/\S*#(\w+)/;

const CLIPPY_WARNINGS = /^warning: .+ generated (\d+) warnings?(?: \((\d+) duplicates?\))?/;
const CLIPPY_ERRORS = /^error: could not compile .+ due to (\d+) previous errors?/;
const ESLINT_TOTAL = /^✖ (\d+) problems? \((\d+) errors?, (\d+) warnings?\)/;
const FOUND_TOTAL = /^Found (\d+) errors?(?: \((?:\d+ fixed, )?(\d+) remaining\))?(?:\.| in |$)/;
const GOLANGCI_TOTAL = /^(\d+) issues?[.:]/;
const PYRIGHT_TOTAL = /^(\d+) errors?, (\d+) warnings?, \d+ informations?/;
const MSBUILD_TOTAL = /^\s*(\d+) (Warning|Error)\(s\)\s*$/;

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

/** An ESLint file name: after a blank line, before its first problem. */
const eslintHeader = (lines: string[], i: number): boolean =>
  /^\S/.test(lines[i]!) && (lines[i - 1] ?? '').trim() === '' && ESLINT.test(lines[i + 1] ?? '');

/** Where an ESLint message of more than one line ends: at the next problem, the next file or the total. */
function eslintRuleBelow(lines: string[], from: number): string | null {
  let last = '';
  for (let i = from; i < lines.length; i++) {
    const l = lines[i]!;
    if (ESLINT.test(l) || ESLINT_TOTAL.test(l) || eslintHeader(lines, i)) break;
    if (l.trim() !== '') last = l;
  }
  return /\S\s{2}([@\w][\w@/.-]*)$/.exec(last)?.[1] ?? null;
}

/** mypy --pretty wraps a long message by the width of the line, so the parts are joined up to the code that ends it. */
function mypyWrapped(lines: string[], from: number, message: string): string {
  let joined = message.trimEnd();
  for (let i = from; i < from + 10 && i < lines.length && !/\[[\w-]+\]$/.test(joined); i++) {
    const l = lines[i]!;
    if (!/^\S/.test(l) || COLON.test(l) || FOUND_TOTAL.test(l)) break;
    joined = `${joined} ${l.trim()}`;
  }
  return /\[[\w-]+\]$/.test(joined) ? joined : message;
}

/** A `path:line:col: message` line, with the rule as each tool writes it. Null: a note, or only a wrapper. */
function colonProblem(lines: string[], i: number, m: RegExpExecArray): Problem | null {
  const [, file, line, rest] = m as unknown as [string, string, string, string];
  // golangci-lint's compile error: the real place follows on the next line.
  if (rest.startsWith(': # ')) return null;
  if (/^(\/\/|\/\*|#|>|\*|-)/.test(file)) return null;
  const leveled = /^(?:fatal )?(error|warning|note): (.*)$/.exec(rest);
  if (leveled?.[1] === 'note') return null;
  const level = leveled?.[1] ?? 'error';
  let message = leveled?.[2] ?? rest;
  let rule: string | null = null;
  if (/\.(pyi?|ipynb)$/.test(file)) {
    if (leveled) message = mypyWrapped(lines, i + 1, message);
    const coded = leveled ? /^(.*?)\s+\[([\w-]+)\]$/.exec(message) : /^(?:([A-Z]+\d+)(?: \[\*\])?|(invalid-syntax):) (.*)$/.exec(message);
    if (coded && leveled) [message, rule] = [coded[1]!, coded[2]!];
    else if (coded) [message, rule] = [coded[3]!, coded[1] ?? coded[2]!];
  } else if (file.endsWith('.go')) {
    const named = /^(.*) \(([a-z][\w-]*)\)$/.exec(message);
    if (named) [message, rule] = [named[1]!, named[2]!];
  }
  return problem(file, line, level, message, rule);
}

/** `root`: the copy's folder, taken out of paths and messages. `cut`: the output was cut. Problems: only the errors, or the warnings when there is no error. */
export function parseLint(output: string, o: { root: string; cut: boolean }): Parsed {
  if (o.cut) return { readable: false, why: 'the output was cut' };
  const lines = withoutRoot(output.replace(ANSI, ''), o.root).split(/\r\n?|\n/);
  const found: Problem[] = [];
  /** A total covers the problems since the one before it. */
  let since = 0;
  /** MSBuild prints each problem again in its summary. */
  const msbuild = new Map<string, Level>();
  const msbuildSaid: Partial<Record<Level, number>> = {};
  // cargo counts per crate, and crates compile side by side, so its totals are added up over the whole output.
  const clippy = { error: 0, warning: 0 };
  const clippySaid: Partial<Record<Level, number>> = {};
  let eslintFile = '';
  let wrong: string | null = null;

  const total = (said: number, level?: Level): void => {
    const read = found.slice(since).filter((p) => level === undefined || p.level === level).length;
    if (said !== read) wrong ??= `the total in the output says ${said} problems, ${read} were read`;
  };

  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    // A line of source that ruff or clippy quotes.
    if (/^\s*\d*\s*\|/.test(l)) continue;
    let m: RegExpExecArray | null;

    if ((m = CLIPPY_WARNINGS.exec(l))) {
      clippySaid.warning = (clippySaid.warning ?? 0) + Number(m[1]) - Number(m[2] ?? 0);
      since = found.length;
    } else if ((m = CLIPPY_ERRORS.exec(l))) {
      clippySaid.error = (clippySaid.error ?? 0) + Number(m[1]);
      since = found.length;
    } else if ((m = ESLINT_TOTAL.exec(l))) {
      total(Number(m[1]));
      total(Number(m[2]), 'error');
      total(Number(m[3]), 'warning');
      since = found.length;
    } else if ((m = PYRIGHT_TOTAL.exec(l))) {
      total(Number(m[1]), 'error');
      total(Number(m[2]), 'warning');
      since = found.length;
    } else if ((m = FOUND_TOTAL.exec(l) ?? GOLANGCI_TOTAL.exec(l))) {
      total(Number(m[2] ?? m[1]));
      since = found.length;
    } else if ((m = MSBUILD_TOTAL.exec(l))) {
      msbuildSaid[m[2] === 'Error' ? 'error' : 'warning'] = Number(m[1]);
    } else if ((m = ARROW.exec(l))) {
      const head = lines[i - 1] ?? '';
      const ruff = RUFF_HEAD.exec(head);
      const rust = CLIPPY_HEAD.exec(head);
      if (ruff) found.push(problem(m[1]!, m[2]!, 'error', ruff[3]!, ruff[1] ?? ruff[2]!));
      else if (rust) {
        // The link stands under every use of a lint; the `#[warn(...)]` note only under the first, so it is no rule.
        let rule = rust[2] ?? null;
        for (let j = i + 1; rule === null && j < lines.length && !CLIPPY_HEAD.test(lines[j]!); j++) {
          const lint = CLIPPY_LINT.exec(lines[j]!);
          if (lint) rule = `clippy::${lint[1]}`;
        }
        found.push(problem(m[1]!, m[2]!, rust[1]!, rust[3]!, rule));
        clippy[rust[1] as Level]++;
      }
    } else if ((m = ESLINT.exec(l))) {
      const named = /^(.*?\S)\s{2,}(\S+)$/.exec(m[4]!);
      found.push(problem(eslintFile, m[1]!, m[3]!, named?.[1] ?? m[4]!, named?.[2] ?? eslintRuleBelow(lines, i + 1)));
    } else if ((m = PYRIGHT.exec(l))) {
      if (m[3] === 'information') continue;
      let last = m[4]!;
      for (let j = i + 1; /^\s{4}/.test(lines[j] ?? '') && !PYRIGHT.test(lines[j]!); j++) last = lines[j]!;
      const rule = /\s\((report\w+)\)$/.exec(last)?.[1] ?? null;
      found.push(problem(m[1]!, m[2]!, m[3]!, m[4]!.replace(/\s\(report\w+\)$/, ''), rule));
    } else if ((m = TSC_PRETTY.exec(l))) {
      found.push(problem(m[1]!, m[2]!, m[3]!, m[5]!, m[4]!));
    } else if ((m = CODED.exec(l))) {
      const p = problem(m[1]!, m[2]!, m[3]!, m[5]!.replace(PROJECT, ''), m[4]!);
      if (PROJECT.test(m[5]!)) {
        if (msbuild.has(l.trim())) continue;
        msbuild.set(l.trim(), p.level);
      }
      found.push(p);
    } else if ((m = NO_FILE.exec(l))) {
      found.push(problem('', null, m[1]!, m[3]!, m[2]!));
    } else if ((m = NO_PLACE.exec(l))) {
      const p = problem(/proj$/.test(m[1]!) ? m[1]! : '', null, m[2]!, m[4]!.replace(PROJECT, ''), m[3]!);
      if (msbuild.has(l.trim())) continue;
      msbuild.set(l.trim(), p.level);
      found.push(p);
    } else if ((m = COLON.exec(l.replace(/^vet: /, '')))) {
      const p = colonProblem(lines, i, m);
      if (p) found.push(p);
    } else if ((m = PAREN.exec(l))) {
      found.push(problem(m[1]!, m[2]!, 'error', m[3]!, null));
    } else if (eslintHeader(lines, i)) {
      eslintFile = l.trim();
    }
  }

  for (const level of ['error', 'warning'] as const) {
    const said = clippySaid[level];
    if (said !== undefined && said !== clippy[level]) wrong ??= `cargo's total says ${said} ${level}s, ${clippy[level]} were read`;
    const built = msbuildSaid[level];
    const read = [...msbuild.values()].filter((v) => v === level).length;
    if (built !== undefined && built !== read) wrong ??= `the total of the build says ${built} ${level}s, ${read} were read`;
  }
  if (wrong !== null) return { readable: false, why: wrong };
  if (found.length === 0) return { readable: false, why: 'no problem could be read in the output' };
  const errors = found.filter((p) => p.level === 'error');
  return { readable: true, problems: errors.length > 0 ? errors : found };
}

/** Hash of file, level, message and rule, never line or column: 16 hex digits. */
export function problemKey(p: Problem, file: string = p.file): string {
  // Some messages name another line ("already defined on line 3"), which moves with the code too.
  const message = p.message.replace(/\bline \d+/g, 'line N');
  return createHash('sha256').update(JSON.stringify([file, p.level, message, p.rule])).digest('hex').slice(0, 16);
}

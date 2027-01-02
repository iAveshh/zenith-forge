import { DOCS } from '../docs-url.js';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs';
import path, { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { toolPath } from '../cli/runner.js';
import { ALERTS_WORKFLOW, renderAlertsWorkflow } from '../ci/alerts-workflow.js';
import { PINNED_ACTIONS, renderWorkflow, validatePins } from '../ci/workflow.js';
import { PRELUDE_CORE, PRELUDE_PATH } from '../ci/script.js';
import { loadConfig } from '../config/load.js';
import { configProblems, modelProblems, modelWarnings } from '../cli/stage.js';
import { githubSuggestions, githubWarnings, readGithubFiles, type Suggestion } from './github-files.js';
import { hasDefaultRegistry } from '../net/hosts.js';
import { detectStack, TEST_COMMAND_UNSET, type DetectedStack } from './detect.js';
import { loadProfile, type Profile } from '../env/profile.js';
import { NAME_RE } from '../env/names.js';
import { imageEntryKey, resolveEnvironments, type ResolvedEnv } from '../env/resolve.js';
import { zforgeConfigSchema, hasCiAgent, ALERTS_ENVIRONMENT, ALERTS_SECRET, JIRA_EMAIL_SECRET, JIRA_SECRET, OPENCODE_REMOVED, REVIEWER_HARNESSES, reviewerHarnesses, type AuthKind, type ZforgeConfig, type Harness, type ThirdPartyEntry } from '../config/schema.js';
import { getAdapter, loadCoreBundle } from '../harness/index.js';
import { checkRegistry, loadRegistry } from '../third-party/registry.js';
import { ZFORGE_VERSION } from '../version.js';
import { jiraTemplate, TICKET_SECTIONS } from '../ticket-sections.js';
import { BEGIN_HASH, choosePins, END_HASH, OWNER_RE, remembered } from './remembered.js';

/** Registry entries the install ships into a client repo (looked up by name in third-party.json). */
/**
 * Registry entries an install ships (bundled in `.zforge/zforge.mjs`). superpowers is NOT shipped: the skills only
 * reference it "where available" and fall back to inline steps (it stays in third-party.json as a reviewed reference).
 */
export const SHIPPED_ENTRIES = ['zod', 'yaml', 'picomatch'] as const;

/** The registry's entries for the components an install ships; a first install writes them into zforge.yaml. */
export function shippedEntries(registryPath: string = join(zforgeRoot(), 'third-party.json'), registry: ThirdPartyEntry[] = loadRegistry(registryPath)): ThirdPartyEntry[] {
  return SHIPPED_ENTRIES.map((name) => {
    const e = registry.find((r) => r.name === name);
    if (!e) throw new Error(`registry ${registryPath} has no entry for shipped component "${name}"`);
    return e;
  });
}

export const BEGIN_MD = '<!-- BEGIN zforge -->';
export const END_MD = '<!-- END zforge -->';
export { BEGIN_HASH, END_HASH };

export const PROTECTED_OWNED_PATHS = [
  '/.zforge/', '/zforge-packs/', '/.claude/', '/.github/workflows/', '/.github/actions/', '/.github/CODEOWNERS',
  '/zforge.yaml', '/CODEOWNERS', '/docs/CODEOWNERS',
  // Workspace-writable customisation a Copilot (or other) run loads: skills, agents, hooks, instructions, MCP.
  '/.github/skills/', '/.github/agents/', '/.github/hooks/', '/.github/copilot/', '/.github/copilot-instructions.md',
  '/.github/instructions/', '/.github/mcp.json', '/.mcp.json', '/.agents/',
  // OpenCode's project config, skills and agents. zforge no longer supports OpenCode (2026-12-16), but a member
  // may still have it installed locally, and it would load these files, so they stay protected.
  '/.opencode/', '/opencode.json', '/opencode.jsonc',
  // The agent's own instruction files are policy.
  '/AGENTS.md', '/CLAUDE.md',
  // The rest of the workflow's PROTECTED array (src/ci/script.ts): test/conformance.test.ts keeps the lists identical.
  '/.github/dependabot.yml', '/.github/dependabot.yaml', '/.npmrc', '/.gitattributes', '/.gitmodules', '/.yarnrc*', '/bunfig.toml',
  // The project's CI scripts, and the config of the tools that update or check its workflows.
  '/.github/scripts/', '/.github/renovate.json', '/.github/renovate.json5', '/renovate.json', '/renovate.json5', '/.renovaterc', '/.renovaterc.json',
  '/.github/zizmor.yml', '/.github/zizmor.yaml', '/zizmor.yml', '/zizmor.yaml', '/.github/actionlint.yml', '/.github/actionlint.yaml',
] as const;

/** Where GitHub looks for CODEOWNERS. It reads only the first file that exists, in this order. */
export const CODEOWNERS_PATHS = ['.github/CODEOWNERS', 'CODEOWNERS', 'docs/CODEOWNERS'] as const;

/**
 * The same paths as git pathspecs (no leading or trailing slash), in the same order: the workflow's PROTECTED array
 * (src/ci/script.ts) and the local run's protected-path check (src/local/run.ts). test/conformance.test.ts keeps the
 * three lists equal.
 */
export const PROTECTED_PATHS: readonly string[] = PROTECTED_OWNED_PATHS.map((p) => p.replace(/^\/+/, '').replace(/\/+$/, ''));

/** A path the agent may never change (the workflow's PROTECTED_RE over PROTECTED_PATHS). */
export function isProtected(path: string): boolean {
  return PROTECTED_PATHS.some((p) => (p.endsWith('*') ? !path.includes('/') && path.startsWith(p.slice(0, -1)) : path === p || path.startsWith(`${p}/`)));
}

/** In-memory stand-in for the unpinned scaffold placeholder, so the install can still render. The CI install of it fails loudly. */
const UNPINNED_VERSION = '0.0.0';

export interface InstallOptions {
  target: string;
  /** Needed for a first install; later zforge.yaml (with `agents: []`, the manifest) says it. */
  harness?: Harness;
  /** How the agent signs in; defaults to the harness's own licence or key (DEFAULT_AUTH). */
  auth?: AuthKind;
  model?: string;
  /** Needed for a first install; later zforge.yaml says it. */
  client?: string;
  coreDir?: string;
  cliPath?: string;
  owner?: string;
  defaultBranch?: string;
  force?: boolean;
  /** Overwrites only these edited files, as `force` does. */
  replace?: string[];
  now?: Date;
  registryPath?: string;
  /** `owner/repo@tag` -> 40-hex commit SHA for the workflow's actions (see renderWorkflow); 'shipped' drops the team's own. */
  pins?: Record<string, string> | 'shipped';
  /** What a person answered, for a first zforge.yaml; refused when zforge.yaml exists. */
  answers?: {
    /** Instead of the detected commands. */
    stack?: { testCommand: string; installCommand?: string; buildCommand?: string; lintCommand?: string; typeCommand?: string };
    /** Who runs the agents, and with what sign-in; `local` is the members' own computers, with no CI agent. */
    runs: 'key' | 'licence' | 'local';
    /** null: zforge does not deploy. */
    deploy: { command: string; environment: string; approval: 'environment' | 'label'; secrets: string[] } | null;
    reviewers: string[];
    highRisk: string[];
    /** File patterns of numbered files that zforge gives free numbers; absent or empty: the setting is not written. */
    numberedFiles?: string[];
  };
}

type Answers = NonNullable<InstallOptions['answers']>;

export interface InstallResult {
  written: string[];
  /** Files an earlier install wrote that this one deleted. */
  removed: string[];
  unchanged: string[];
  skipped: string[];
  warnings: string[];
  /** What the person does next (the secret to set); printed by the CLI. */
  next: string[];
  /** Settings the project's own files suggest; printed by the CLI, never written into zforge.yaml. */
  suggestions: Suggestion[];
}

/** Sign-in scaffolded when `--auth` is not given. */
export const DEFAULT_AUTH: Record<Harness, AuthKind> = { 'claude-code': 'anthropic-key', copilot: 'copilot-licence', cursor: 'anthropic-key' };
const LICENCE_WARNING = "one person's licence pays for every run on this repository";

/** The zforge repo root, found from this module (src/install/ under tsx, dist/ in the bundle). */
function zforgeRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  for (const c of [resolve(here, '..', '..'), resolve(here, '..')]) {
    if (existsSync(join(c, 'core', 'AGENTS.md')) && existsSync(join(c, 'third-party.json'))) return c;
  }
  throw new Error('cannot locate the zforge repo root (core/ and third-party.json); pass --core, --registry and --cli');
}

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

interface Op {
  path: string;
  /** The final bytes (already merged for merged files). */
  content: Buffer;
  mode?: number;
  /** Managed files are tracked in the manifest and skipped when locally edited. */
  prevHash?: string | undefined;
  managed: boolean;
}

interface Manifest {
  zforgeVersion: string;
  harness: string;
  cliSha256: string;
  files: Record<string, string>;
  /** The ref after `@` of each PINNED_ACTIONS action in the zforge.yml that `files` has the hash of. */
  workflowActions?: Record<string, string>;
  /** The CODEOWNERS owner; absent when none was ever given. */
  owner?: string;
  /** The team's own action pins (never the shipped ones). */
  pins: Record<string, string>;
  /** The pins the last written zforge.yml was rendered with: a SHA in the file that differs was changed by the team. */
  writtenPins?: Record<string, string>;
  thirdParty: ThirdPartyEntry[];
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]));
  }
  return v;
}

// ---------- path safety ----------

/** Resolves `rel` inside `realRoot`, rejecting `..`, absolute paths and any symlink component. */
function safePath(realRoot: string, rel: string): string {
  if (rel === '' || isAbsolute(rel) || rel.split('/').some((c) => c === '..' || c === '' || c === '.')) {
    throw new Error(`refusing unsafe install path: ${JSON.stringify(rel)}`);
  }
  let cur = realRoot;
  const parts = rel.split('/');
  for (const [i, part] of parts.entries()) {
    cur = join(cur, part);
    let st;
    try {
      st = lstatSync(cur);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw e;
    }
    if (st.isSymbolicLink()) throw new Error(`refusing to write through a symlink: ${rel} (at ${cur})`);
    if (i < parts.length - 1 && !st.isDirectory()) throw new Error(`cannot install ${rel}: ${cur} exists and is not a directory`);
  }
  return join(realRoot, rel);
}

/** The agent instruction files; a link between these three is followed. */
const INSTRUCTION_FILES: readonly string[] = ['CLAUDE.md', 'AGENTS.md', '.github/copilot-instructions.md'];
/** Where a linked skill or agent file may be: protected folders only. */
const AGENT_DIRS = ['.agents/', '.claude/', '.github/skills/', '.github/agents/'];
const MAX_LINKS = 8;

/**
 * The repository-relative path an adapter file is written to: `rel`, or where its links lead. A link is followed only
 * where the agent can change neither it nor its target; any other link throws. .claude/settings.json follows none.
 */
function linkedPath(realRoot: string, rel: string): string {
  const done: string[] = [];
  const todo = rel.split('/');
  let fromTarget = 0; // how many of the next parts come from a link's target: those must exist
  let links = 0;
  let first: { at: string; to: string } | undefined;
  const advice = rel === '.claude/settings.json' ? `make ${rel} a real file, with no link above it`
    : INSTRUCTION_FILES.includes(rel) ? 'point it at one of CLAUDE.md, AGENTS.md or .github/copilot-instructions.md, or replace it with a real file'
      : 'point it at a protected folder such as .agents/skills, or replace it with a real file or folder';
  const refuse = (): never => {
    throw new Error(`refusing to write through a symlink: ${rel}: ${first!.at} points to ${first!.to}, which the install does not follow; ${advice}`);
  };
  while (todo.length > 0) {
    const part = todo.shift()!;
    const mustExist = fromTarget > 0;
    if (mustExist) fromTarget--;
    if (part === '' || part === '.') continue;
    if (part === '..') {
      if (done.pop() === undefined) refuse();
      continue;
    }
    const at = [...done, part].join('/');
    let st;
    try {
      st = lstatSync(join(realRoot, at));
    } catch (e) {
      if (!['ENOENT', 'ENOTDIR'].includes((e as NodeJS.ErrnoException).code ?? '')) throw e;
      if (mustExist) refuse();
    }
    if (!st?.isSymbolicLink()) {
      done.push(part);
      continue;
    }
    const to = readlinkSync(join(realRoot, at));
    first ??= { at, to };
    const parts = to.split('/').filter((c) => c !== '' && c !== '.');
    // `..` only at the start: after a folder it would change meaning if that folder were later made a link.
    const lateUp = parts.some((c, i) => c === '..' && i > 0 && parts[i - 1] !== '..');
    if (++links > MAX_LINKS || isAbsolute(to) || lateUp || !PROTECTED_PATHS.some((p) => at === p || at.startsWith(`${p}/`))) refuse();
    todo.unshift(...parts);
    fromTarget += parts.length;
  }
  const real = done.join('/');
  if (first === undefined) return rel;
  const allowed = INSTRUCTION_FILES.includes(rel)
    ? INSTRUCTION_FILES.includes(real) && lstatSync(join(realRoot, real)).isFile()
    : AGENT_DIRS.some((d) => real.startsWith(d)) && real.endsWith('.md'); // never settings.json or another config file
  if (!allowed || rel === '.claude/settings.json') refuse();
  return real;
}

function readExisting(abs: string, rel: string): Buffer | undefined {
  let st;
  try {
    st = lstatSync(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  if (!st.isFile()) throw new Error(`${rel} exists and is not a regular file`);
  return readFileSync(abs);
}

/** Where atomicWrite puts its temporary file: next to the target. `p` is the platform's path functions. */
export function temporaryFile(abs: string, p: Pick<typeof path, 'basename' | 'dirname' | 'join'> = path): { dir: string; prefix: string; file: string } {
  const dir = p.dirname(abs);
  const prefix = `.${p.basename(abs)}.zforge-tmp-`;
  return { dir, prefix, file: p.join(dir, `${prefix}${process.pid}`) };
}

function atomicWrite(abs: string, content: Buffer, mode: number): void {
  const { dir, prefix, file: tmp } = temporaryFile(abs);
  mkdirSync(dir, { recursive: true });
  for (const f of readdirSync(dir)) {
    if (f.startsWith(prefix)) {
      try {
        unlinkSync(join(dir, f));
      } catch {
        /* best effort */
      }
    }
  }
  try {
    writeFileSync(tmp, content, { flag: 'wx', mode });
    chmodSync(tmp, mode);
    renameSync(tmp, abs);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* nothing to clean */
    }
    throw e;
  }
}

/** True when git checks files out with CRLF line endings and commits them with LF (git's usual setting on Windows). */
function gitConvertsCrlf(root: string): boolean {
  try {
    return execFileSync(toolPath('git'), ['-C', root, 'config', '--type=bool', '--get', 'core.autocrlf'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString().trim() === 'true';
  } catch {
    return false;
  }
}

// ---------- merge helpers ----------

const isCrlf = (t: string): boolean => t.includes('\r\n') && !/(^|[^\r])\n/.test(t);
const toLf = (t: string): string => (isCrlf(t) ? t.replace(/\r\n/g, '\n') : t);
const fromLf = (t: string, crlf: boolean): string => (crlf ? t.replace(/\n/g, '\r\n') : t);

function findBlock(lines: string[], begin: string, end: string, label: string): [number, number] | undefined {
  const bs = lines.flatMap((l, i) => (l.trim() === begin ? [i] : []));
  const es = lines.flatMap((l, i) => (l.trim() === end ? [i] : []));
  if (bs.length === 0 && es.length === 0) return undefined;
  if (bs.length !== 1 || es.length !== 1 || es[0]! < bs[0]!) {
    throw new Error(`${label}: malformed zforge managed block (need exactly one BEGIN followed by one END marker); fix it by hand`);
  }
  return [bs[0]!, es[0]!];
}

/** `text` without the lines that are exactly one of `drop`, outside the managed block; line endings are kept. */
function withoutLines(text: string, drop: readonly string[]): string {
  let inBlock = false;
  return text.split(/(?<=\n)/).filter((l) => {
    if (l.trim() === BEGIN_MD) inBlock = true;
    else if (l.trim() === END_MD) inBlock = false;
    return inBlock || !drop.includes(l.replace(/\r?\n$/, ''));
  }).join('');
}

/** Replaces the managed block in `existing` (between begin/end marker lines) in place, or appends one. CRLF files stay CRLF. */
export function applyBlock(existing: string | undefined, begin: string, end: string, bodyLines: string[], label: string): string {
  const block = [begin, ...bodyLines, end];
  if (existing === undefined || existing === '') return block.join('\n') + '\n';
  const crlf = isCrlf(existing);
  const text = toLf(existing);
  const lines = text.split('\n');
  const at = findBlock(lines, begin, end, label);
  if (!at) {
    const base = text.endsWith('\n') ? text : text + '\n';
    return fromLf(base + (base.endsWith('\n\n') ? '' : '\n') + block.join('\n') + '\n', crlf);
  }
  return fromLf([...lines.slice(0, at[0]), ...block, ...lines.slice(at[1] + 1)].join('\n'), crlf);
}

/**
 * Like applyBlock, but the block always ends up LAST (CODEOWNERS is last-match-wins). Returns `moved` when
 * non-blank lines used to follow the block.
 */
export function placeBlockLast(existing: string | undefined, begin: string, end: string, bodyLines: string[], label: string): { text: string; moved: boolean } {
  const block = [begin, ...bodyLines, end];
  if (existing === undefined || existing === '') return { text: block.join('\n') + '\n', moved: false };
  const crlf = isCrlf(existing);
  const lines = toLf(existing).split('\n');
  const at = findBlock(lines, begin, end, label);
  if (!at) {
    const base = toLf(existing);
    const t = (base.endsWith('\n') ? base : base + '\n');
    return { text: fromLf(t + (t.endsWith('\n\n') ? '' : '\n') + block.join('\n') + '\n', crlf), moved: false };
  }
  const before = lines.slice(0, at[0]);
  const after = lines.slice(at[1] + 1);
  const moved = after.some((l) => l.trim() !== '');
  if (!moved) return { text: fromLf([...before, ...block].join('\n') + '\n', crlf), moved: false };
  const rest = [...before, ...after];
  while (rest.length > 0 && rest[rest.length - 1]!.trim() === '') rest.pop();
  return { text: fromLf([...rest, '', ...block].join('\n') + '\n', crlf), moved: true };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Generic merge: client scalars win, arrays are unioned (client first, deep-equal dedupe), objects merge recursively. */
function mergeValue(client: unknown, ours: unknown): unknown {
  if (Array.isArray(client) && Array.isArray(ours)) {
    const out = [...client];
    const seen = new Set(client.map((x) => JSON.stringify(x)));
    for (const x of ours) {
      const k = JSON.stringify(x);
      if (!seen.has(k)) {
        seen.add(k);
        out.push(structuredClone(x));
      }
    }
    return out;
  }
  if (isObj(client) && isObj(ours)) {
    const out: Record<string, unknown> = { ...client };
    for (const [k, v] of Object.entries(ours)) out[k] = k in client ? mergeValue(client[k], v) : structuredClone(v);
    return out;
  }
  return client;
}

const sameMatcher = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

/**
 * Merges our settings into the client's. Keeps every existing key (see mergeValue). `hooks`: each of our hook entries
 * is added unless the exact (event, matcher, command, if) tuple already exists; the same command under a different
 * matcher or `if` does not count (the guard would not fire as intended) and is reported in `warnings`.
 * `advisorModel` is zforge's when ours has one (zforge.yaml sets advisor.model); a replaced value is in `warnings`.
 */
export function mergeSettings(existing: Record<string, unknown>, ours: Record<string, unknown>, warnings: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = structuredClone(existing);
  for (const [k, v] of Object.entries(ours)) {
    if (k === 'hooks' && isObj(v)) {
      const cur = out['hooks'];
      if (cur !== undefined && !isObj(cur)) throw new Error('.claude/settings.json: "hooks" is not an object; fix it by hand');
      const hooks: Record<string, unknown> = isObj(cur) ? cur : {};
      for (const [event, groups] of Object.entries(v)) {
        const existingGroups = hooks[event];
        if (existingGroups !== undefined && !Array.isArray(existingGroups)) {
          throw new Error(`.claude/settings.json: hooks.${event} is not an array; fix it by hand`);
        }
        const list: unknown[] = existingGroups ?? [];
        const entries = list.flatMap((g) => (isObj(g) && Array.isArray(g['hooks']) ? (g['hooks'] as unknown[]).filter(isObj).map((h) => ({ g, h })) : []));
        for (const g of groups as Record<string, unknown>[]) {
          const missing: Record<string, unknown>[] = [];
          for (const h of g['hooks'] as Record<string, unknown>[]) {
            const exact = entries.some((e) => sameMatcher(e.g['matcher'], g['matcher']) && e.h['command'] === h['command'] && (e.h['if'] ?? null) === (h['if'] ?? null));
            if (exact) continue;
            missing.push(h);
            if (entries.some((e) => e.h['command'] === h['command'])) {
              warnings.push(`.claude/settings.json: the client already has hook command ${JSON.stringify(h['command'])} in ${event} under a different matcher or "if"; ours was added as well`);
            }
          }
          if (missing.length > 0) list.push({ ...g, hooks: missing });
        }
        hooks[event] = list;
      }
      out['hooks'] = hooks;
    } else if (k === 'advisorModel') {
      if (k in out && out[k] !== v) warnings.push(`.claude/settings.json: advisorModel changed from ${JSON.stringify(out[k])} to ${JSON.stringify(v)} (advisor.model in zforge.yaml)`);
      out[k] = v;
    } else if (!(k in out)) {
      out[k] = structuredClone(v);
    } else {
      out[k] = mergeValue(out[k], v);
    }
  }
  return out;
}

// ---------- CODEOWNERS ----------

interface Candidate {
  /** The first part of the path that is a symlink (the file itself or a folder above it); absent for a regular file. */
  link?: string | undefined;
}

function linkIn(root: string, rel: string): string | undefined {
  const parts = rel.split('/');
  return parts.map((_p, i) => parts.slice(0, i + 1).join('/')).find((p) => lstatSync(join(root, p)).isSymbolicLink());
}

/** What GitHub could read at `rel`: a file or a link, else nothing. Never reads it, never throws. */
function codeownersAt(root: string, rel: string): Candidate | undefined {
  try {
    const st = lstatSync(join(root, rel));
    return st.isFile() || st.isSymbolicLink() ? { link: linkIn(root, rel) } : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a regular file that is not behind a link; undefined for anything else. */
function codeownersText(root: string, rel: string): string | undefined {
  const at = codeownersAt(root, rel);
  if (at === undefined || at.link !== undefined) return undefined;
  try {
    return readFileSync(join(root, rel), 'utf8');
  } catch {
    return undefined; // an unreadable file never stops the install
  }
}

/** True when the text holds a line that is neither blank nor a comment, outside the managed block. */
function hasOwnRules(text: string): boolean {
  let inBlock = false;
  return text.split('\n').some((l) => {
    const t = l.trim();
    if (t === BEGIN_HASH) inBlock = true;
    else if (t === END_HASH) inBlock = false;
    else return !inBlock && t !== '' && !t.startsWith('#');
    return false;
  });
}

/** True when the file is the managed block and blank lines, nothing else. */
function onlyManagedBlock(text: string): boolean {
  const lines = text.split('\n').map((l) => l.trim());
  const at = [lines.indexOf(BEGIN_HASH), lines.indexOf(END_HASH)] as const;
  return at[0] >= 0 && at[1] > at[0] && lines.every((l, i) => l === '' || (i >= at[0] && i <= at[1]));
}

/** The one owner of the text's zforge block; undefined when there is none or the block cannot be read. */
function ownerOfBlock(text: string | undefined): string | undefined {
  try {
    return remembered(undefined, text).owner;
  } catch {
    return undefined;
  }
}

/** What the project's other CODEOWNERS files lose because GitHub reads only `used`. */
function codeownersWarnings(root: string, used: string, usedText: string | undefined): string[] {
  const later = CODEOWNERS_PATHS.slice((CODEOWNERS_PATHS as readonly string[]).indexOf(used) + 1).filter((p) => codeownersAt(root, p) !== undefined);
  const blockOnly = usedText !== undefined && onlyManagedBlock(usedText);
  // Without `used`, GitHub reads the first later file: only its rules come back into force.
  const hidden = blockOnly && hasOwnRules(codeownersText(root, later[0] ?? '') ?? '') ? later[0] : undefined;
  return later.map((p) => (p === hidden
    ? `${used}: holds only zforge's block, so the project's rules in ${p} are not in force since an earlier install; to repair, delete ${used} and re-run the install with --owner`
    : `${p}: ignored by GitHub, which reads only ${used} (the first CODEOWNERS of .github/, the root and docs/)`));
}

const linkedCodeownersWarning = (link: string, folder: boolean, owner: string): string =>
  `${link} is a symlink: no zforge rules were added to CODEOWNERS (the install does not write through a link); replace the ${folder ? 'linked folder with a real folder' : 'link with a regular file'} and re-run the install with --owner, or add these protected paths by hand with the owner ${owner}: ${PROTECTED_OWNED_PATHS.join(' ')}`;

// ---------- workflow action refs ----------

const actionRef = (ref: string): [string, string] => [ref.slice(0, ref.indexOf('@')), ref.slice(ref.indexOf('@') + 1)];
const SHA_RE = /^[0-9a-f]{40}$/;
/** A `uses:` line of one of zforge's actions: up to the `@`, the action, its ref, an optional comment, CR. */
// Built on use: an import cycle reaches this module before PINNED_ACTIONS exists.
const usesRe = (): RegExp => new RegExp(`^([ \\t]*(?:- )?uses:[ \\t]+(${Object.keys(PINNED_ACTIONS).join('|')})@)([^\\s#]+)([ \\t]+#[^\\r\\n]*)?(\\r?)$`, 'gm');

/** The ref of each of zforge's actions as renderWorkflow writes it with these pins. */
function renderedRefs(pins: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.values(PINNED_ACTIONS).map((ref) => {
    const [name, tag] = actionRef(ref);
    return [name, pins[ref] ?? tag];
  }));
}

/** What the zforge.yml of the last install may have had as refs. The hash decides which of these is right. */
function previousRefs(recorded: unknown, pins: Record<string, string>): Record<string, string>[] {
  const tags = renderedRefs({});
  // A manifest without the field: the tags, or the pins of this run (the same pins file as last time).
  if (!isObj(recorded)) return [tags, renderedRefs(pins)];
  const known = Object.entries(recorded).filter(([name, ref]) => name in tags && typeof ref === 'string');
  return [{ ...tags, ...(Object.fromEntries(known) as Record<string, string>) }];
}

/**
 * True when zforge.yml is as the last install left it, or differs only in the refs (and trailing comments) of
 * zforge's own actions (a version bump, for example by Dependabot).
 */
export function onlyRefsDiffer(existing: string, prevHash: string, recorded: unknown, pins: Record<string, string>): boolean {
  if (sha256(existing) === prevHash) return true;
  return previousRefs(recorded, pins).some((was) =>
    sha256(existing.replace(usesRe(), (_m, head: string, name: string, _ref: string, _note: string, cr: string) => `${head}${was[name]}${cr}`)) === prevHash);
}

/**
 * The pins an existing zforge.yml holds: `owner/repo@tag` to the commit SHA, for each of zforge's actions that
 * every `uses:` of it in the file pins to one and the same SHA and that `pins` does not cover.
 */
export function keptShaPins(existing: string, pins: Record<string, string> = {}): Record<string, string> {
  const uses = [...existing.matchAll(usesRe())];
  return Object.fromEntries(Object.values(PINNED_ACTIONS).flatMap((ref) => {
    const [name] = actionRef(ref);
    const refs = [...new Set(uses.filter((m) => m[2] === name).map((m) => m[3]!))];
    return pins[ref] === undefined && refs.length === 1 && SHA_RE.test(refs[0]!) ? [[ref, refs[0]!]] : [];
  }));
}

/** What a rewrite of zforge.yml takes away from zforge's `uses:` lines: other refs, and comments. */
function usesWarnings(path: string, existing: string, workflow: string, rendered: Record<string, string>): string[] {
  // A step the new file no longer has (a removed tool) was not replaced, and its comment goes with the step.
  const uses = [...existing.matchAll(usesRe())].filter((m) => workflow.includes(`uses: ${m[2]}@`));
  const replaced = uses.filter((m) => m[3] !== rendered[m[2]!]).map((m) => `${m[2]}@${m[3]} was replaced by ${m[2]}@${rendered[m[2]!]}`);
  const dropped = uses.filter((m) => m[3] === rendered[m[2]!] && m[4] !== undefined).map((m) => `the comment on ${m[2]}@${m[3]} was dropped`);
  const out: string[] = [];
  if (replaced.length > 0) out.push(`${path}: ${[...new Set(replaced)].join(', ')} (a ref changed outside zforge, for example by Dependabot; the installer's refs win, --pins chooses them)`);
  if (dropped.length > 0) out.push(`${path}: ${[...new Set(dropped)].join(', ')} (zforge writes this file without comments)`);
  return out;
}

/** zforge's actions that this zforge.yml still names by something other than a commit SHA. */
function actionsOnTags(workflow: string): string[] {
  return [...new Set([...workflow.matchAll(usesRe())].filter((m) => !SHA_RE.test(m[3]!)).map((m) => `${m[2]}@${m[3]}`))];
}

/** The reviewed commit SHAs this release ships for the workflow's actions. */
function shippedPins(coreDir: string): Record<string, string> {
  const path = join(coreDir, 'action-pins.json');
  const { pins } = JSON.parse(readFileSync(path, 'utf8')) as { pins?: Record<string, string> };
  const missing = Object.values(PINNED_ACTIONS).filter((ref) => pins?.[ref] === undefined);
  if (missing.length > 0) throw new Error(`${path} has no pin for ${missing.join(', ')}`);
  validatePins(pins!);
  return pins!;
}

// ---------- scaffold ----------

/** A file name of the project as text: no control character, so it cannot start a new line of zforge.yaml. */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '');

/** What the installer says about the stack commands it wrote into a new zforge.yaml. */
function stackWarnings(found: DetectedStack | null): string[] {
  if (found === null) return ['zforge.yaml: could not tell the project type; set stack.testCommand (and stack.installCommand if dependencies must be installed); validate-config fails until you do'];
  const also = found.also.length > 0 ? ` (also seen: ${oneLine(found.also.join(', '))})` : '';
  const warning = found.warning === undefined ? undefined : oneLine(found.warning);
  if (found.testCommand === TEST_COMMAND_UNSET) return [`zforge.yaml: ${warning}${also}; set stack.testCommand; validate-config fails until you do`];
  const more = [warning, found.unrun === undefined ? undefined : oneLine(found.unrun)].flatMap((w) => (w === undefined ? [] : [`zforge.yaml: ${w}`]));
  return [`zforge.yaml: stack commands were guessed from ${oneLine(found.from)}${also}; check them`, ...more];
}

/** Why a new zforge.yaml has no check that the project looks meant to have. */
const checkWarnings = (found: DetectedStack | null): string[] => (found?.checksNote === undefined ? [] : [`zforge.yaml: ${oneLine(found.checksNote)}`]);

/** For a project that has no lint or type check yet: what the two settings would be. Said, never written. */
function checkSuggestion(found: DetectedStack | null, config: ZforgeConfig): Suggestion[] {
  const { lintCommand, typeCommand } = config.stack;
  if (lintCommand !== undefined || typeCommand !== undefined) return [];
  const lines = (['lintCommand', 'typeCommand'] as const).flatMap((k) => (found?.[k] === undefined ? [] : [`  ${k}: ${found[k]}\n`]));
  const how = lines.length > 0 ? '' : ' To set them, add them under stack in zforge.yaml, each with the command that runs the check, and run the install again.';
  const note = found?.checksNote === undefined ? '' : ` Note: ${oneLine(found.checksNote)}.`;
  return [{
    setting: 'stack.lintCommand, stack.typeCommand',
    why: `zforge can run your linter and type checker on every change: a new problem stops it, and old ones are only counted.${how}${note}`,
    ...(lines.length > 0 && { yaml: `stack:\n${lines.join('')}` }),
  }];
}

/** git's own answer about one path; false also when it cannot answer (not a repository, no git). */
function gitIgnores(root: string, path: string): boolean {
  try {
    // Without the global ignore file of the person installing: the runner that deploys does not have it.
    execFileSync(toolPath('git'), ['-C', root, '-c', 'core.excludesFile=/dev/null', 'check-ignore', '-q', '--no-index', '--', path], { stdio: 'ignore', timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The deploy job runs the install command and then refuses a file git does not know (deploy_tree_ok in
 * src/ci/script.ts): what a guessed command leaves in the project must be ignored or committed.
 */
function installLeftovers(root: string, command: string | undefined): string[] {
  if (command === undefined) return [];
  const has = (name: string): boolean => existsSync(join(root, name));
  const refuses = 'the install command creates it, and a deploy refuses files git does not know';
  const ignore = (pattern: string, ...samples: string[]): string[] =>
    samples.every((p) => gitIgnores(root, p)) ? [] : [`add ${pattern} to .gitignore: ${refuses}`];
  const commit = (file: string): string[] => (has(file) || gitIgnores(root, file) ? [] : [`commit ${file}: ${refuses}`]);

  if (/pip install -e (\.|"\.\[[A-Za-z0-9._-]+\]")$/.test(command)) return ignore('*.egg-info/', 'x.egg-info/PKG-INFO', ...(has('src') ? ['src/x.egg-info/PKG-INFO'] : []));
  if (/^(npm|yarn|npx --yes (pnpm@10|corepack yarn)) /.test(command)) {
    // `npm install` is guessed only without a lock file, and always writes one.
    return [...ignore('node_modules/', 'node_modules/x'), ...(command === 'npm install' ? [`commit package-lock.json: ${refuses}`] : [])];
  }
  if (/^dotnet restore( [A-Za-z0-9._/-]+)?$/.test(command)) return ignore('obj/', 'obj/x', ...(command.includes(' src/') ? ['src/x/obj/x'] : []));
  if (command.startsWith('composer install')) return [...ignore('vendor/', 'vendor/x'), ...commit('composer.lock')];
  if (command === 'cargo fetch') return commit('Cargo.lock');
  return [];
}

/** A string that YAML reads back as it is: JSON's quoting is YAML's. */
const q = (s: string): string => JSON.stringify(s);

const MAX_ANSWER = 4000;

/** It goes into the workflow's `environment:`, quoted, where GitHub reads `${{` as an expression. */
export const validEnvironment = (name: string): boolean => name.trim() !== '' && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(name) && !name.includes('${{');

/** An answer goes into zforge.yaml as one string on one line; anything else is refused. */
function checkAnswers(answers: Answers): void {
  const { stack, deploy, reviewers, highRisk, numberedFiles = [] } = answers;
  const values: [string, string | undefined][] = [
    ['stack.testCommand', stack?.testCommand], ['stack.installCommand', stack?.installCommand], ['stack.buildCommand', stack?.buildCommand],
    ['stack.lintCommand', stack?.lintCommand], ['stack.typeCommand', stack?.typeCommand],
    ['deploy.command', deploy?.command], ['deploy.environment', deploy?.environment],
    ...(deploy?.secrets ?? []).map((v): [string, string] => ['deploy.secrets', v]),
    ...reviewers.map((v): [string, string] => ['reviewers', v]),
    ...highRisk.map((v): [string, string] => ['tiers.rules', v]),
    ...numberedFiles.map((v): [string, string] => ['numberedFiles.files', v]),
  ];
  for (const [name, value] of values) {
    // Longer than any command, name or path: the check that refuses it later names no field.
    if (value !== undefined && value.length > MAX_ANSWER) throw new Error(`cannot write zforge.yaml: ${name} must be at most ${MAX_ANSWER} characters`);
    if (value !== undefined && (value.trim() === '' || /[\u0000-\u001f\u007f-\u009f\u2028\u2029\ufeff]|\p{Cs}/u.test(value))) {
      throw new Error(`cannot write zforge.yaml: ${name} must be one line of text, not empty and with no control character`);
    }
  }
  if (deploy !== null && !validEnvironment(deploy.environment)) throw new Error('cannot write zforge.yaml: deploy.environment takes a name of one line, without ${{');
}

/** The `stack:` block: the answered or detected commands, or a placeholder that validate-config refuses. */
function stackBlock(found: DetectedStack | null, answered?: Answers['stack']): string {
  const commands = answered ?? found;
  const note = found === null || answered !== undefined ? '' : `  # found from ${oneLine(found.from)}; check it`;
  const unset = commands === null || commands.testCommand === TEST_COMMAND_UNSET;
  const value = (v: string): string => (answered === undefined ? v : q(v));
  const optional = (key: string, v: string | undefined): string => (v === undefined ? '' : `  ${key}: ${value(v)}${note}\n`);
  const tools = Object.entries(found?.tools ?? {}).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}\n`).join('');
  const check = (key: 'lintCommand' | 'typeCommand', what: string): string =>
    (commands?.[key] === undefined ? `  # ${key}: <your command>   # optional: ${what}; new problems stop a change\n` : optional(key, commands[key]));
  return `stack:
  language: ${found?.language ?? 'other'}   # the project's primary language
  testCommand: ${unset ? `${TEST_COMMAND_UNSET}  # TODO: the command that runs the full test suite` : `${value(commands.testCommand)}${note}`}
  # formatCommand: <your command>   # optional: zforge formats the agent's changes with it
${commands?.buildCommand === undefined ? `  # buildCommand: <your command>   # ${answered === undefined ? 'TODO: ' : ''}optional build command\n` : optional('buildCommand', commands.buildCommand)}${check('lintCommand', 'zforge runs your linter on every change')}${check('typeCommand', 'zforge runs your type checker on every change')}  # Dependency install, run by the workflow's trusted deps step with NO secrets (install scripts run repo code).
${optional('installCommand', commands?.installCommand)}${tools === '' ? '' : `  tools:\n${tools}`}`;
}

/** zforge deploys nothing: the schema still wants a command and an environment, and no gate reaches them. */
const NO_DEPLOY = `# zforge does not deploy this project: no gate below lists deploy, so nothing here runs.
deploy:
  adapter: command
  command: 'echo "TODO: set the deploy command" && exit 1'
  timeoutSeconds: 600
  environment: staging
gates:
  medium: ["spec", "plan"]
  high: ["spec", "plan"]
`;

const APPROVALS = {
  environment: "The GitHub environment of the deploy job; its required reviewers approve each deploy.",
  label: 'The GitHub environment of the deploy job; a person approves each deploy with the label zforge:deploy-approved (weaker).',
};

/** The `deploy:` block: the answer, or a placeholder that fails. */
function deployBlock(answers: Answers | undefined): string {
  if (answers === undefined) {
    return `deploy:
  adapter: command
  # TODO: replace with the real deploy command. This placeholder fails on purpose so an unconfigured deploy is loud.
  command: 'echo "TODO: set the deploy command" && exit 1'
  timeoutSeconds: 600
  # TODO: must match a protected GitHub environment with required reviewers
  # (${DOCS}/guides/deploy.md#approve-a-deploy)
  environment: staging
`;
  }
  const d = answers.deploy;
  if (d === null) return NO_DEPLOY;
  return `deploy:
  adapter: command
  command: ${q(d.command)}
  timeoutSeconds: 600
  # ${APPROVALS[d.approval]}
  environment: ${q(d.environment)}
  approval: ${d.approval}
${d.secrets.length === 0 ? '' : `  secrets: [${d.secrets.map(q).join(', ')}]\n`}`;
}

/** `reviewers:` and `tiers:`. A high-risk rule needs a reviewer: without one it is only a comment. */
function reviewBlock(answers: Answers | undefined): string {
  if (answers === undefined) {
    return `# TODO: GitHub logins of the human reviewers requested for high-tier changes. validate-config fails while this is
# empty and a high tier is configured (the example rule below).
reviewers: []
tiers:
  default: medium
  rules:
    # TODO: replace the example with the client's high-risk areas.
    - tier: high
      paths:
        - "src/payments/**"
`;
  }
  const { reviewers, highRisk } = answers;
  const rule = (paths: readonly string[]): string[] => ['rules:', '  - tier: high', '    paths:', ...paths.map((p) => `      - ${q(p)}`)];
  const commented = (why: string, paths: readonly string[]): string[] => [`# ${why}`, ...rule(paths).map((l) => `# ${l}`)];
  const rules = highRisk.length === 0 ? commented('No high-risk path is set. An example:', ['src/payments/**'])
    : reviewers.length === 0 ? commented('No high-risk rule: a high-risk change needs a reviewer. With one in reviewers, use:', highRisk)
      : rule(highRisk);
  return `# GitHub logins of the human reviewers of high-tier changes.
reviewers: [${reviewers.map(q).join(', ')}]
tiers:
  default: medium
${rules.map((l) => `  ${l}\n`).join('')}`;
}

/** `numberedFiles:`, only from an answer. */
function numberedBlock(answers: Answers | undefined): string {
  const files = answers?.numberedFiles ?? [];
  if (files.length === 0) return '';
  return `# Files that begin with a number, such as migrations: zforge gives a change a free number before its deploy
# (${DOCS}/daily-use.md#numbered-files). With ask, a file that was deployed is renamed only after a person
# comments /zforge update renumber.
numberedFiles:
  - files: [${files.map(q).join(', ')}]
    afterDeploy: ask
`;
}

function scaffold(client: string, harness: Harness, auth: AuthKind, model: string | undefined, branch: string, entries: ThirdPartyEntry[], stack: DetectedStack | null, answers?: Answers): string {
  const tp = stringifyYaml(entries.map((e) => ({ name: e.name, version: e.version, license: e.license, reviewedAt: e.reviewedAt, source: e.source })), { lineWidth: 0 })
    .trimEnd().split('\n').map((l) => `  ${l}`).join('\n');
  const agents = answers?.runs === 'local'
    ? `# No CI agent: members run the agent stages on their own computers (zforge run).
agents: []
localHarnesses: [${harness}]`
    : `# The agent and how it signs in. The workflow refuses to start while its secret is empty.
# (${DOCS}/guides/sign-in.md)
agents:
  - harness: ${harness}
    auth: ${auth}${harness === 'copilot' ? `
    # TODO: pin the Copilot CLI version you tested (exact semver). validate-config fails until you do; then re-run \`zforge install\` to refresh the workflow.
    version: "TODO-pin-the-version"` : ''}`;
  return `# zforge.yaml: ${answers === undefined ? 'generated by `zforge install`. Resolve every TODO before the first run.' : 'written from your answers (`zforge setup`).'}
# This file is protected: the workflow always reads it from the default branch, never from a PR.
client: ${q(client)}
${agents}
${model === undefined ? '# model: <model id>   # optional: the model every agent uses; unset, each agent program picks its own' : `model: ${q(model)}   # the model every agent uses`}
${stackBlock(stack, answers?.stack)}codeHost:
  kind: github
  defaultBranch: ${q(branch)}
${deployBlock(answers)}${reviewBlock(answers)}${numberedBlock(answers)}advisor:
  enabled: true
${(REVIEWER_HARNESSES as readonly Harness[]).includes(harness)
    ? `# Guide to the AI reviewer (${DOCS}/guides/ai-review.md).
# The AI reviewer reviews each change after verify; more agent runs per change. false turns it off.`
    : `# Guide to the AI reviewer (${DOCS}/guides/ai-review.md).
# The AI reviewer needs ${REVIEWER_HARNESSES.join(' or ')}; ${harness} cannot run it, so it is off.`}
aiReview:
  enabled: ${(REVIEWER_HARNESSES as readonly Harness[]).includes(harness)}
${harness === 'claude-code' && !hasDefaultRegistry({ stack: { language: stack?.language ?? 'other' } as ZforgeConfig['stack'] }) ? `# Guide to network limits (${DOCS}/guides/network.md).
# Network limits: not switched on, this stack has no default package registry. To use it add a network section with mode: report and your registry under network.deps.
` : harness === 'claude-code' ? `# Guide to network limits (${DOCS}/guides/network.md).
# Network limits: report logs the calls the limit would refuse and refuses no host, but the agent, install, tests, build and format already run as separate accounts without sudo or Docker (Docker-based tests can fail); enforce refuses; off is no limit. Claude Code only.
network:
  mode: report
` : ''}telemetry:
  optIn: false
# Optional Jira: uncomment to require a Jira ticket id on every ticket, spec and pull request.
# jira:
#   projectKey: ABC
# Registry entries this install ships (from zforge's third-party.json).
thirdParty:
${tp}
`;
}

/** The files git tracks in `root`; none when git fails. */
function trackedFiles(root: string): string[] {
  try {
    return execFileSync(toolPath('git'), ['-C', root, 'ls-files', '-z'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 60_000, maxBuffer: 256 << 20 })
      .toString().split('\0').filter((f) => f !== '');
  } catch {
    return [];
  }
}

/** The remote's default branch as git knows it locally, else as the remote says; undefined when neither does. */
function detectDefaultBranch(target: string): string | undefined {
  const git = (args: string[]): string => {
    try {
      return execFileSync(toolPath('git'), ['-C', target, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 15_000 }).toString();
    } catch {
      return '';
    }
  };
  const local = /^refs\/remotes\/origin\/(.+)$/.exec(git(['symbolic-ref', 'refs/remotes/origin/HEAD']).trim())?.[1];
  return local ?? /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(git(['ls-remote', '--symref', 'origin', 'HEAD']))?.[1];
}

const PRETTIER_CONFIGS = ['.prettierignore', '.prettierrc', '.prettierrc.json', '.prettierrc.yaml', '.prettierrc.yml', '.prettierrc.js', '.prettierrc.cjs', '.prettierrc.mjs', '.prettierrc.toml', 'prettier.config.js', 'prettier.config.cjs', 'prettier.config.mjs', 'prettier.config.ts'];
const ESLINT_CONFIGS = ['eslint.config.js', 'eslint.config.mjs', 'eslint.config.cjs', 'eslint.config.ts', '.eslintrc', '.eslintrc.json', '.eslintrc.js', '.eslintrc.cjs', '.eslintrc.yaml', '.eslintrc.yml'];

function usesPrettier(root: string): boolean {
  if (PRETTIER_CONFIGS.some((f) => existsSync(join(root, f)))) return true;
  try {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, unknown>;
    return 'prettier' in pkg || ['dependencies', 'devDependencies'].some((k) => isObj(pkg[k]) && 'prettier' in (pkg[k] as object));
  } catch {
    return false;
  }
}

// ---------- ticket form ----------

const FORM_PATH = '.github/ISSUE_TEMPLATE/zforge-change.yml';
const JIRA_TEMPLATE_PATH = '.zforge/jira-ticket-template.md';

/** The GitHub ticket form. No `labels:` key (a person adds `zforge` to start the run); the Jira field only with `jira` configured. */
function ticketForm(jiraKey: string | undefined): string {
  const field = (label: string, description: string, required: boolean): Record<string, unknown> => ({
    type: 'textarea', attributes: { label, description }, validations: { required },
  });
  const body: Record<string, unknown>[] = [];
  if (jiraKey !== undefined) {
    body.push({
      type: 'input',
      attributes: { label: 'Jira ticket', description: `The Jira ticket id of this change, for example ${jiraKey}-123.`, placeholder: `${jiraKey}-123` },
      validations: { required: true },
    });
  }
  body.push(...TICKET_SECTIONS.map((x) => field(x.name, x.description, x.required)));
  return '# Managed by `zforge install`. Add the label `zforge` after creating the ticket to start the run.\n' + stringifyYaml({
    name: 'Zforge change',
    description: 'A change for zforge to build',
    title: 'Add ...',
    body,
  }, { lineWidth: 0 });
}

// ---------- main ----------

export function installZforge(opts: InstallOptions): InstallResult {
  const now = opts.now ?? new Date();
  const result: InstallResult = { written: [], removed: [], unchanged: [], skipped: [], warnings: [], next: [], suggestions: [] };
  const found = opts.defaultBranch ?? detectDefaultBranch(opts.target);
  const branch = found ?? 'main';
  if (opts.client !== undefined && (opts.client.length < 1 || opts.client.length > 100 || !opts.client.trim() || /[\x00-\x1f\x7f]/.test(opts.client))) {
    throw new Error('invalid client: 1-100 characters, no control characters or newlines');
  }
  if (
    !/^[A-Za-z0-9][A-Za-z0-9._\/-]*$/.test(branch) || branch.includes('..') || branch.includes('//') || branch.includes('@{') ||
    /[\/.]$/.test(branch) || branch.endsWith('.lock') || branch.split('/').some((c) => c.startsWith('.') || c.endsWith('.lock'))
  ) {
    throw new Error(`invalid default branch: ${JSON.stringify(branch)} (must be a valid git branch name)`);
  }
  if (opts.owner !== undefined && !OWNER_RE.test(opts.owner)) {
    throw new Error(`invalid owner ${JSON.stringify(opts.owner)}: expected @user or @org/team`);
  }

  // 1. target
  let st;
  try {
    st = statSync(opts.target);
  } catch {
    throw new Error(`target does not exist: ${opts.target}`);
  }
  if (!st.isDirectory()) throw new Error(`target is not a directory: ${opts.target}`);
  const root = realpathSync(opts.target);
  try {
    execFileSync(toolPath('git'), ['-C', root, 'rev-parse', '--is-inside-work-tree'], { stdio: 'pipe' });
  } catch {
    result.warnings.push('target is not a git work tree; run git init (or point --target at a checkout) before committing');
  }

  // The last install's manifest and zforge.yaml come first: they hold the answers a re-install does not give.
  let prev: Partial<Manifest> = {};
  const manAbs = safePath(root, '.zforge/MANIFEST.json');
  const manExisting = readExisting(manAbs, '.zforge/MANIFEST.json');
  if (manExisting) {
    try {
      const p: unknown = JSON.parse(manExisting.toString('utf8'));
      if (isObj(p)) prev = p as Partial<Manifest>;
    } catch {
      result.warnings.push('.zforge/MANIFEST.json is unreadable; local-edit detection is off for this run');
    }
  }
  const prevFiles = isObj(prev.files) ? (prev.files as Record<string, string>) : {};

  const cfgAbs = safePath(root, 'zforge.yaml');
  const cfgExisting = readExisting(cfgAbs, 'zforge.yaml');
  const answers = opts.answers;
  if (answers !== undefined) {
    if (cfgExisting !== undefined) throw new Error('zforge.yaml exists already: answers are for a first install only; change it with `zforge settings set`');
    if (opts.auth !== undefined) throw new Error('--auth and the answers both say how the agent signs in: give one');
    checkAnswers(answers);
  }
  const existingConfig = cfgExisting === undefined ? undefined : loadConfig(cfgAbs);
  let harness = opts.harness;
  if (harness === undefined && existingConfig !== undefined) {
    const local: readonly string[] = existingConfig.localHarnesses;
    harness = hasCiAgent(existingConfig)
      ? existingConfig.harness
      : local.includes(prev.harness ?? '') ? (prev.harness as Harness) : existingConfig.localHarnesses[0];
  }
  if (harness === undefined) throw new Error('--harness is required for a first install');
  const client = existingConfig?.client ?? opts.client;
  if (client === undefined) throw new Error('--client is required for a first install');
  const adapter = getAdapter(harness); // throws for cursor

  // GitHub reads one CODEOWNERS only: a new one in .github/ would switch off the project's own.
  const coPath = CODEOWNERS_PATHS.find((c) => codeownersAt(root, c) !== undefined) ?? CODEOWNERS_PATHS[0];
  const last = remembered(prev, codeownersText(root, coPath), opts.owner, coPath);
  const owner = last.owner;

  const registryPath = opts.registryPath ?? join(zforgeRoot(), 'third-party.json');
  const registry = loadRegistry(registryPath);
  const check = checkRegistry(registry, now);
  if (!check.ok) throw new Error(`third-party registry check failed, refusing to install:\n${check.problems.map((p) => `  - ${p}`).join('\n')}`);
  const shipped = shippedEntries(registryPath, registry);

  const cliPath = opts.cliPath ?? join(zforgeRoot(), 'dist', 'zforge.mjs');
  if (!existsSync(cliPath)) throw new Error(`zforge CLI bundle not found at ${cliPath}: run \`npm run bundle\` first`);
  const cli = readFileSync(cliPath);

  const coreDir = opts.coreDir ?? join(zforgeRoot(), 'core');
  const core = loadCoreBundle(coreDir);

  // 2. zforge.yaml
  const ops: Op[] = [];
  let config: ZforgeConfig;
  if (cfgExisting === undefined) {
    // `local` writes no agents entry, so its auth is not used.
    const auth = answers?.runs === 'licence' ? (harness === 'copilot' ? 'copilot-licence' : 'claude-licence')
      : answers?.runs === 'key' ? 'anthropic-key' : opts.auth ?? DEFAULT_AUTH[harness];
    if (auth === 'openai-compatible') {
      throw new Error(`auth openai-compatible needs baseUrl, secret and model: write the agents entry in zforge.yaml by hand (${DOCS}/guides/sign-in.md), then re-run the install`);
    }
    const stack = detectStack(root);
    const text = scaffold(client, harness, auth, opts.model, branch, shipped, stack, answers);
    // Answered commands are not guesses: only what the install command leaves behind still matters.
    result.warnings.push(...(answers?.stack === undefined ? [...stackWarnings(stack), ...checkWarnings(stack)] : []), ...installLeftovers(root, (answers?.stack ?? stack)?.installCommand));
    if (answers !== undefined && answers.highRisk.length > 0 && answers.reviewers.length === 0) {
      result.warnings.push('zforge.yaml: no high-risk rule was written, only a comment: a high-risk change needs a reviewer');
    }
    if (answers?.deploy?.approval === 'environment' && answers.reviewers.length === 0) {
      result.warnings.push('zforge.yaml: deploy.approval is environment and reviewers is empty, so nobody can approve a deploy: name a reviewer');
    }
    if (found === undefined) result.warnings.push("zforge.yaml: could not find the default branch, wrote 'main'; check codeHost.defaultBranch or re-run with --default-branch");
    const parsed = parseYaml(text) as { agents: Record<string, unknown>[] } & Record<string, unknown>;
    if (harness === 'copilot' && parsed.agents.length > 0) {
      parsed.agents[0]!['version'] = UNPINNED_VERSION;
      result.warnings.push('zforge.yaml: agents[0].version is a placeholder; validate-config fails until you pin the Copilot CLI version you tested, then re-run the install (the generated workflow installs @github/copilot@0.0.0 until then and fails)');
    }
    const checked = zforgeConfigSchema.safeParse(parsed);
    if (!checked.success) {
      if (answers !== undefined) throw new Error(`cannot write zforge.yaml: ${checked.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`);
      throw new Error(`cannot scaffold zforge.yaml for --auth ${auth}:\n${checked.error.issues.map((i) => `  - ${i.path.join('.')}: ${i.message}`).join('\n')}`);
    }
    config = checked.data;
    for (const p of configProblems(config)) result.warnings.push(`zforge.yaml: ${p}; validate-config fails until you add them`);
    ops.push({ path: 'zforge.yaml', content: Buffer.from(text), managed: false });
  } else {
    config = existingConfig!;
    if (!hasCiAgent(config)) {
      // A local-only team: any harness it lists for local runs may install.
      if (!config.localHarnesses.includes(harness as (typeof config.localHarnesses)[number])) {
        throw new Error(`existing zforge.yaml has no CI agent and localHarnesses does not list ${harness} (it lists ${config.localHarnesses.join(', ')})`);
      }
    } else if (config.harness !== harness) {
      throw new Error(`existing zforge.yaml has harness ${config.harness} but --harness is ${harness}`);
    }
    if (opts.client !== undefined && opts.client !== config.client) {
      throw new Error(`existing zforge.yaml has client ${config.client} but --client is ${opts.client}; edit zforge.yaml instead`);
    }
    // The file is never modified: a sign-in given on the command line must match it.
    if (!hasCiAgent(config)) {
      if (opts.auth !== undefined || opts.model !== undefined) {
        throw new Error(`existing zforge.yaml has no CI agent (agents: []) but --${opts.auth !== undefined ? 'auth' : 'model'} is given; edit zforge.yaml instead`);
      }
    } else {
      const entry = config.agents[0]!;
      if (opts.auth !== undefined && opts.auth !== entry.auth) {
        throw new Error(`existing zforge.yaml has auth ${entry.auth} but --auth is ${opts.auth}; edit zforge.yaml instead`);
      }
      if (opts.model !== undefined && opts.model !== entry.model) {
        throw new Error(`existing zforge.yaml has model ${entry.model ?? '(none)'} but --model is ${opts.model}; edit zforge.yaml instead`);
      }
    }
    ops.push({ path: 'zforge.yaml', content: cfgExisting, managed: false }); // never modified; reported as unchanged
    // aiReview.enabled absent: the default (aiReviewDefault) decides, and it changed on 2026-12-19; say what it is now.
    const raw = parseYaml(cfgExisting.toString('utf8')) as { aiReview?: { enabled?: unknown } } | null;
    if (raw?.aiReview?.enabled === undefined) {
      const ci = hasCiAgent(config) ? config.harness : undefined;
      const can = (h: Harness): boolean => (REVIEWER_HARNESSES as readonly Harness[]).includes(h);
      if (config.aiReview.enabled) {
        result.warnings.push(`zforge.yaml: the AI reviewer is now on by default for ${reviewerHarnesses(config).join(', ')} (aiReview.enabled is not set); it adds agent runs for every change, a workflow_dispatch trigger and the restart job; set aiReview.enabled: false in zforge.yaml to keep it off`);
      } else if (ci !== undefined && can(ci)) {
        const blockers = reviewerHarnesses(config).filter((h) => !can(h));
        result.warnings.push(`zforge.yaml: the AI reviewer is off by default although the CI agent (${ci}) could run it: ${blockers.join(', ')} in localHarnesses cannot (aiReview.enabled is not set); a change in the middle of an AI review goes on without it; set aiReview.enabled in zforge.yaml to choose`);
      }
    }
  }

  // Files an earlier OpenCode install wrote are neither updated nor deleted (a member's own OpenCode may still read
  // them, and they may hold the client's own changes); they stay protected, so the agent cannot change them either.
  const leftover = ['opencode.json', 'opencode.jsonc', '.opencode/'].filter((p) => existsSync(join(root, p)));
  if (leftover.length > 0) {
    result.warnings.push(`${leftover.join(', ')}: ${OPENCODE_REMOVED}. zforge no longer installs, updates or uses them; delete them in a reviewed commit (they stay protected, so the agent cannot)`);
  }

  // The model settings, as validate-config reads them: people edit zforge.yaml, install and commit. Warnings only here.
  for (const p of modelProblems(config)) result.warnings.push(`zforge.yaml: ${p}; validate-config fails until you do`);
  for (const w of modelWarnings(config)) result.warnings.push(`zforge.yaml: ${w}`);
  if (config.localHarnesses.length > 0) result.next.push('create the label for local runs: gh label create zforge:local --repo <owner>/<repo>');

  // sign-in: who pays, and the one secret to set
  if (!hasCiAgent(config)) {
    result.next.push(`no secret to set: no CI agent (agents: []), so members run the agent stages locally with node .zforge/zforge.mjs run <id> (localHarnesses: ${config.localHarnesses.join(', ')})`);
  } else {
    const entry = config.agents[0]!;
    if (entry.auth === 'claude-licence' || entry.auth === 'copilot-licence') {
      result.warnings.push(`zforge.yaml: auth ${entry.auth}: ${LICENCE_WARNING}; use a dedicated account's token`);
    }
    const secretName = adapter.ciAuth(entry).secretName;
    result.next.push(secretName === null
      ? `no secret to set for auth ${entry.auth}: the job token signs in with copilot-requests: write, billed to the organisation (its policy must allow Copilot CLI billed to the organization)`
      : `set the repository secret ${secretName}: gh secret set ${secretName} --repo <owner>/<repo>`);
  }

  if (config.jira?.tickets === true) {
    const k = config.jira.projectKey;
    result.next.push(`set the repository secret ${JIRA_SECRET} (an API token of zforge's own Jira account, one for the whole team, not a developer's own${config.jira.email === undefined ? '' : `, ${config.jira.email}`}): gh secret set ${JIRA_SECRET} --repo <owner>/<repo>`);
    if (config.jira.email === undefined) result.next.push(`set the repository secret ${JIRA_EMAIL_SECRET} (that account's e-mail; jira.email is not in zforge.yaml): gh secret set ${JIRA_EMAIL_SECRET} --repo <owner>/<repo>`);
    result.next.push(`Jira tickets: write descriptions as in ${JIRA_TEMPLATE_PATH}, add the label zforge, then start a run: gh workflow run zforge.yml -f change=${k}-123`);
  }

  // Item 7: zforge relies on GitHub dismissing approvals given before a later push; checked with the person's gh.
  result.next.push('check that the default branch dismisses stale pull request approvals (warns only): node .zforge/zforge.mjs validate-config --remote --repo <owner>/<repo>');

  // The project's own .github files, read before anything is written (the first issue form is the install's own).
  const github = readGithubFiles(root);
  result.warnings.push(...githubWarnings(github, config));
  result.suggestions = githubSuggestions(github, config, trackedFiles(root));
  // A new zforge.yaml already has them, or the lines to write them in.
  if (cfgExisting !== undefined) result.suggestions.push(...checkSuggestion(detectStack(root), config));

  // 3. adapter files: for every harness in agents and localHarnesses (the --harness one first). A path two harnesses
  // share (AGENTS.md) is written once, from the first.
  const harnesses = [...new Set<Harness>([harness, ...config.agents.map((a) => a.harness), ...config.localHarnesses])];
  // `link` is the adapter's path, `path` the file written: they differ where the client keeps a link there.
  const installFiles = harnesses.flatMap((h) => getAdapter(h).installFiles(core, config))
    .filter((f, i, all) => all.findIndex((g) => g.path === f.path) === i)
    .map((f) => ({ link: f.path, path: linkedPath(root, f.path), content: f.content }));
  const managedPaths: string[] = [];
  const isPointer = (p: string): boolean => p === 'CLAUDE.md' || p === '.github/copilot-instructions.md';
  const withBlock = installFiles.find((f) => f.link === 'AGENTS.md')?.path;
  // Claude Code may resolve the import from the folder of the real file, where there is no AGENTS.md.
  const copilotFile = '.github/copilot-instructions.md';
  if (installFiles.some((f) => f.link === 'CLAUDE.md' && f.path === copilotFile) && withBlock !== copilotFile) {
    throw new Error(`refusing to install: CLAUDE.md is a link to ${copilotFile} but AGENTS.md is not that file, and an @AGENTS.md import there may resolve from .github/; link CLAUDE.md to AGENTS.md, or link AGENTS.md to ${copilotFile}`);
  }
  // Pointer lines an earlier install left in the file that is now AGENTS.md too.
  const selfImports = installFiles.filter((f) => isPointer(f.link) && f.path === withBlock).map((f) => f.content.trim());
  for (const f of installFiles) {
    // One real file gets one write. A pointer that is AGENTS.md itself would import itself: the block is enough.
    if (isPointer(f.link) && f.path === withBlock) continue;
    const prior = ops.findIndex((o) => o.path === f.path);
    if (prior >= 0 && !isPointer(f.link)) {
      const other = installFiles.find((g) => g.path === f.path)!;
      if (other.content === f.content) continue;
      throw new Error(`refusing to install: ${other.link} and ${f.link} are one file (${f.path}) but their text differs; make one of them a real file or folder`);
    }
    const abs = safePath(root, f.path);
    const existing = readExisting(abs, f.path);
    if (f.link === '.claude/settings.json') {
      let content = f.content;
      if (existing !== undefined) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(existing.toString('utf8'));
        } catch (e) {
          throw new Error(`.claude/settings.json is not valid JSON, refusing to touch it: ${(e as Error).message}`);
        }
        if (!isObj(parsed)) throw new Error('.claude/settings.json is not a JSON object, refusing to touch it');
        const merged = mergeSettings(parsed, JSON.parse(f.content) as Record<string, unknown>, result.warnings);
        content = JSON.stringify(merged) === JSON.stringify(parsed) ? existing.toString('utf8') : JSON.stringify(merged, null, 2) + '\n';
      }
      ops.push({ path: f.path, content: Buffer.from(content), managed: false });
    } else if (isPointer(f.link)) {
      const line = f.content.trim();
      let content = f.content;
      // Two pointer files that are one real file: the second line goes into the first one's write.
      const current = prior >= 0 ? ops.splice(prior, 1)[0]!.content : existing;
      if (current !== undefined) {
        const text = current.toString('utf8');
        if (text.split('\n').some((l) => l.trim() === line)) content = text;
        else {
          const crlf = isCrlf(text);
          content = (text.endsWith('\n') || text === '' ? text : text + (crlf ? '\r\n' : '\n')) + fromLf(f.content, crlf);
        }
      }
      ops.push({ path: f.path, content: Buffer.from(content), managed: false });
    } else if (f.link === 'AGENTS.md') {
      const text = existing === undefined ? undefined : withoutLines(existing.toString('utf8'), selfImports);
      const content = applyBlock(text, BEGIN_MD, END_MD, f.content.replace(/\n+$/, '').split('\n'), f.path);
      ops.push({ path: f.path, content: Buffer.from(content), managed: false });
    } else {
      ops.push({ path: f.path, content: Buffer.from(f.content), managed: true, prevHash: prevFiles[f.path] ?? prevFiles[f.link] });
      managedPaths.push(f.path);
    }
  }

  // A client formatter checks every file, so it failed on ours; CLAUDE.md is the client's own file.
  if (usesPrettier(root)) {
    const ignorePath = '.prettierignore';
    const existing = readExisting(safePath(root, ignorePath), ignorePath);
    const entries = ['.zforge/', 'zforge-evidence/', 'zforge.yaml', ...new Set(installFiles.map((f) => f.path).filter((x) => x !== 'CLAUDE.md'))];
    const content = applyBlock(existing?.toString('utf8'), BEGIN_HASH, END_HASH, entries, ignorePath);
    ops.push({ path: ignorePath, content: Buffer.from(content), managed: false });
  }
  if (ESLINT_CONFIGS.some((f) => existsSync(join(root, f)))) {
    result.warnings.push("ESLint is configured: add '.zforge/**' to its ignores (the installer does not edit your lint config), or your lint check fails on the zforge bundle");
  }
  // Spring's nohttp check reads every file of the repository, whatever .gitignore says.
  if (['pom.xml', 'build.gradle', 'build.gradle.kts'].some((f) => existsSync(join(root, f)) && readFileSync(join(root, f), 'utf8').includes('nohttp'))) {
    result.warnings.push('Your build runs the nohttp check, which reads every file: leave .zforge, .claude, zforge-evidence and zforge-work out of it (the installer does not edit your build files), or your build fails on zforge\'s files');
  }

  // 3b. ticket form (a managed file: a client's own file of this name is kept, with the local-edit warning)
  safePath(root, FORM_PATH);
  ops.push({ path: FORM_PATH, content: Buffer.from(ticketForm(config.jira?.projectKey)), managed: true, prevHash: prevFiles[FORM_PATH] });
  managedPaths.push(FORM_PATH);
  // jira.tickets: the Jira description template, with the same sections as the form (nothing written with it off).
  if (config.jira?.tickets === true) {
    safePath(root, JIRA_TEMPLATE_PATH);
    ops.push({ path: JIRA_TEMPLATE_PATH, content: Buffer.from(jiraTemplate(config.jira.projectKey)), managed: true, prevHash: prevFiles[JIRA_TEMPLATE_PATH] });
    managedPaths.push(JIRA_TEMPLATE_PATH);
  }

  // 3c. local resources (environments): resolved here, so the workflow is rendered with them and nothing reads a pack
  // when a job runs. Every problem stops the install before a file is written. The catalog packs are copied (only
  // when `environments` is set) so a team can read what exists.
  let resolvedEnv: ResolvedEnv | undefined;
  const extraShipped: ThirdPartyEntry[] = [];
  if (config.environments !== undefined) {
    const packsDir = join(coreDir, 'packs');
    if (existsSync(packsDir)) {
      for (const id of readdirSync(packsDir).sort()) {
        const dir = join(packsDir, id);
        if (!statSync(dir).isDirectory()) continue;
        for (const f of readdirSync(dir).sort()) {
          const rel = `.zforge/packs/${id}/${f}`;
          safePath(root, rel);
          ops.push({ path: rel, content: readFileSync(join(dir, f)), managed: true, prevHash: prevFiles[rel] });
          managedPaths.push(rel);
        }
      }
    }
    let profile: Profile | null = null;
    let profileShipped = false;
    if (config.environments.profile !== undefined) {
      const name = config.environments.profile;
      const file = join(root, 'zforge-packs', 'profiles', `${name}.yaml`);
      if (!existsSync(file)) throw new Error(`environments:\n  - zforge-packs/profiles/${name}.yaml is missing: run zforge profile add ${name} --target <dir>, commit the file, then re-run the install`);
      try {
        profile = loadProfile(file, config.environments.profileSha256!);
      } catch (e) {
        throw new Error(`environments:\n  - ${(e as Error).message}`);
      }
      if (profile.name !== name) throw new Error(`environments:\n  - zforge-packs/profiles/${name}.yaml has name ${profile.name}, expected ${name}`);
      if (owner === undefined) result.warnings.push("zforge-packs/ holds the profile that decides what every project's needs become: add a CODEOWNERS rule naming the zforge owner for /zforge-packs/ and /zforge.yaml and require code-owner review");
    }
    if (Object.keys(config.environments.resources).length > 0 || Object.keys(config.environments.needs).length > 0) {
      try {
        if (profile !== null) {
          // A shipped profile (bytes equal to core/profiles/<name>.yaml) has its images reviewed in zforge's
          // third-party.json; an edited or client-written one needs the client's own thirdParty entries.
          const shippedFile = join(coreDir, 'profiles', `${profile.name}.yaml`);
          profileShipped = existsSync(shippedFile) && sha256Of(readFileSync(shippedFile)) === config.environments.profileSha256;
        }
        resolvedEnv = resolveEnvironments(config.environments, { catalogDir: packsDir, clientDir: join(root, 'zforge-packs') }, profile);
      } catch (e) {
        throw new Error(`environments:\n${(e as Error).message.split('\n').map((l) => `  - ${l}`).join('\n')}`);
      }
      const profileImages = new Set<string>();
      if (profile !== null && !profileShipped) {
        for (const t of Object.values(profile.types)) if (typeof t.local['image'] === 'string') profileImages.add(t.local['image']);
      }
      for (const image of resolvedEnv.images) {
        const key = imageEntryKey(image);
        const own = config.thirdParty.find((e) => e.name === key.name && e.version === key.version);
        const entry = own ?? (profileImages.has(image) ? undefined : registry.find((e) => e.name === key.name && e.version === key.version));
        if (entry === undefined) {
          throw new Error(`image ${image}: add a reviewed thirdParty entry {name: ${key.name}, version: ${key.version}, license, reviewedAt, source} to zforge.yaml (${DOCS}/third-party.md)`);
        }
        const fresh = checkRegistry([entry], now);
        if (!fresh.ok) throw new Error(`image ${image}:\n${fresh.problems.map((p) => `  - ${p}`).join('\n')}`);
        if (own === undefined && !shipped.some((e) => e.name === entry.name && e.version === entry.version) && !extraShipped.includes(entry)) extraShipped.push(entry);
      }
      result.next.push('local resources changed: commit .github/workflows/zforge.yml with zforge.yaml (the run stops while they differ)');
      const clientPack = Object.values(config.environments.resources).some((r) => existsSync(join(root, 'zforge-packs', String(r.local.pack).split('@')[0]!, 'pack.yaml')));
      if (clientPack && owner === undefined) result.warnings.push('a client pack is in use: add a CODEOWNERS rule for /zforge-packs/ (re-run the install with --owner) so a change to it needs review');
    }
  }

  // 4. workflow
  const wfPath = '.github/workflows/zforge.yml';
  // The files the install manages, as git has them: a CRLF checkout is no local edit of the team's.
  const autocrlf = gitConvertsCrlf(root);
  const asGit = (b: Buffer | undefined): Buffer | undefined => (autocrlf && b !== undefined && isCrlf(b.toString('utf8')) ? Buffer.from(toLf(b.toString('utf8'))) : b);
  const wfExisting = asGit(readExisting(safePath(root, wfPath), wfPath))?.toString('utf8');
  const wfPrev = prevFiles[wfPath];
  const given = opts.pins;
  if (given !== undefined && given !== 'shipped') validatePins(given);
  const shippedShas = shippedPins(coreDir);
  const wfUnedited = wfExisting !== undefined && wfPrev !== undefined && onlyRefsDiffer(wfExisting, wfPrev, prev.workflowActions, given === 'shipped' ? shippedShas : given ?? {});
  // The SHAs in the workflow an earlier install wrote (or, with an unreadable manifest, may have written). A SHA is never
  // turned back into a tag, edited file or not; a zforge.yml zforge never wrote gives no pins.
  const oursBefore = manExisting !== undefined && (wfPrev !== undefined || !isObj(prev.files));
  const inFile = wfExisting !== undefined && oursBefore ? keptShaPins(wfExisting) : {};
  const { pins, own } = choosePins({
    existing: inFile, shipped: shippedShas,
    ...(given === undefined ? {} : { given }),
    ...(last.pins === undefined ? {} : { remembered: last.pins }),
    ...(last.writtenPins === undefined ? {} : { written: last.writtenPins }),
  });
  const wfText = renderWorkflow(config, adapter, { pins, ...(resolvedEnv === undefined ? {} : { env: resolvedEnv }) });
  ops.push({ path: wfPath, content: Buffer.from(wfText), managed: true, prevHash: wfPrev });
  managedPaths.push(wfPath);

  // 4b. The alerts workflow: with `alerts` written like zforge.yml; without it, the one an install wrote goes again.
  const alertsPrev = prevFiles[ALERTS_WORKFLOW];
  const alertsExisting = asGit(readExisting(safePath(root, ALERTS_WORKFLOW), ALERTS_WORKFLOW))?.toString('utf8');
  const alertsUnedited = alertsExisting !== undefined && alertsPrev !== undefined && onlyRefsDiffer(alertsExisting, alertsPrev, prev.workflowActions, given === 'shipped' ? shippedShas : given ?? {});
  const removals: string[] = [];
  if (config.alerts !== undefined) {
    ops.push({ path: ALERTS_WORKFLOW, content: Buffer.from(renderAlertsWorkflow(config, { pins })), managed: true, prevHash: alertsPrev });
    const where = `in the environment ${ALERTS_ENVIRONMENT}, open to ${branch} only and with no reviewers`;
    const set = (name: string): string => `gh secret set ${name} --env ${ALERTS_ENVIRONMENT} --repo <owner>/<repo>`;
    if (config.alerts.source !== 'command') result.next.push(`alerts: set the key of your monitoring tool (it only needs to read events), ${where}: ${set(ALERTS_SECRET)}`);
    else if (config.alerts.secrets?.length) result.next.push(`alerts: set the secrets of your command (alerts.secrets), ${where}: ${config.alerts.secrets.map(set).join(' && ')}`);
  } else if (alertsPrev !== undefined && alertsExisting !== undefined) {
    if (alertsUnedited || opts.force || opts.replace?.includes(ALERTS_WORKFLOW)) removals.push(ALERTS_WORKFLOW);
    else result.warnings.push(`${ALERTS_WORKFLOW}: alerts is not set any more, but the file was edited, so it was kept; delete it in a reviewed commit, or it goes on running on its schedule`);
  }

  // 5. CLI bundle
  ops.push({ path: '.zforge/zforge.mjs', content: cli, mode: 0o755, managed: true, prevHash: prev.cliSha256 });
  // 5b. The trusted steps' shared prelude: the workflow loads it from the default branch by its sha256 (PRELUDE_LOADER).
  ops.push({ path: PRELUDE_PATH, content: Buffer.from(PRELUDE_CORE), mode: 0o644, managed: true, prevHash: prevFiles[PRELUDE_PATH] });
  managedPaths.push(PRELUDE_PATH);

  // 6. CODEOWNERS
  if (owner !== undefined) {
    const link = codeownersAt(root, coPath)?.link;
    // A link in .github/ is refused by safePath, as for every other file zforge writes there.
    if (link !== undefined && coPath !== CODEOWNERS_PATHS[0]) result.warnings.push(linkedCodeownersWarning(link, link !== coPath, owner));
    else {
      const existing = readExisting(safePath(root, coPath), coPath);
      result.warnings.push(...codeownersWarnings(root, coPath, existing?.toString('utf8')));
      const body = PROTECTED_OWNED_PATHS.map((p) => `${p} ${owner}`);
      const placed = placeBlockLast(existing?.toString('utf8'), BEGIN_HASH, END_HASH, body, coPath);
      if (placed.moved) result.warnings.push(`${coPath}: client CODEOWNERS entries after the managed block were moved above it (CODEOWNERS is last-match-wins, the managed block must be last)`);
      ops.push({ path: coPath, content: Buffer.from(placed.text), managed: false });
    }
  } else {
    result.warnings.push('no --owner given: no CODEOWNERS written, protected paths (.zforge, .claude, workflows, zforge.yaml, harness customisation dirs) rely on the workflow guard alone; add CODEOWNERS and require code-owner review');
    // Named, never adopted: GitHub no longer reads that block, so its owner may be out of date.
    for (const p of CODEOWNERS_PATHS.filter((c) => c !== coPath)) {
      const old = ownerOfBlock(codeownersText(root, p));
      if (old !== undefined) result.warnings.push(`${p}: holds a zforge block that names ${old}, but GitHub reads only ${coPath}, so it is not in force and its owner was not taken; re-run the install with --owner ${old} if that is still right`);
    }
  }

  // Decide skip/write per op (local-edit detection for managed files), then build the manifest.
  const decided: { op: Op; action: 'write' | 'unchanged' | 'skip'; abs: string }[] = [];
  const files: Record<string, string> = {};
  let cliHash = sha256(cli);
  const wfRefs = renderedRefs(pins);
  // The recorded refs belong to the recorded hash of zforge.yml: a kept file keeps both.
  // Only the actions this workflow uses: the tool actions are there only with stack.tools.
  let workflowActions: unknown = Object.fromEntries(Object.entries(wfRefs).filter(([name]) => wfText.includes(`uses: ${name}@`)));
  for (const op of ops) {
    const abs = safePath(root, op.path);
    const raw = readExisting(abs, op.path);
    const existing = op.managed ? asGit(raw) : raw;
    const newHash = sha256(op.content);
    let action: 'write' | 'unchanged' | 'skip';
    if (existing === undefined) action = 'write';
    else if (existing.equals(op.content)) action = 'unchanged';
    else if (!op.managed) action = 'write';
    else if (opts.force || opts.replace?.includes(op.path) || (op.prevHash !== undefined && sha256(existing) === op.prevHash)) action = 'write';
    else if ((op.path === wfPath && wfUnedited) || (op.path === ALERTS_WORKFLOW && alertsUnedited)) {
      action = 'write';
      result.warnings.push(...usesWarnings(op.path, existing.toString('utf8'), op.content.toString('utf8'), wfRefs));
    } else {
      action = 'skip';
      result.warnings.push(`${op.path}: local edits detected (differs from the last install and from the new version), left as is; re-run with --force to overwrite`);
    }
    if (op.managed) {
      const kept = action === 'skip' ? op.prevHash : newHash;
      if (op.path === wfPath && action === 'skip') workflowActions = prev.workflowActions;
      if (op.path === '.zforge/zforge.mjs') {
        if (kept !== undefined) cliHash = kept;
      } else if (kept !== undefined) files[op.path] = kept;
    }
    decided.push({ op, action, abs });
  }
  // The workflow loads .zforge/prelude.sh only by the sha256 rendered into it: one of the pair kept with local edits while
  // the other is not leaves a pair that never matches, and every trusted step would stop.
  const keptPair = decided.filter((d) => d.action === 'skip' && (d.op.path === wfPath || d.op.path === PRELUDE_PATH)).map((d) => d.op.path);
  if (keptPair.length === 1) {
    result.warnings.push(`${keptPair[0]} was left as is (local edits) but ${keptPair[0] === wfPath ? PRELUDE_PATH : wfPath} was not: the workflow runs ${PRELUDE_PATH} only when it has the hash the workflow was rendered with, so every zforge run would stop; re-run with --force`);
  }
  const wfKept = decided.some((d) => d.op.path === wfPath && d.action === 'skip');
  // A kept file was not rendered now. The SHAs it holds are recorded as seen, so none counts as changed a second time.
  const writtenPins = wfKept ? { ...last.writtenPins, ...inFile } : pins;
  const manifest: Manifest = { zforgeVersion: ZFORGE_VERSION, harness, cliSha256: cliHash, files,
    ...(isObj(workflowActions) ? { workflowActions: workflowActions as Record<string, string> } : {}),
    ...(owner === undefined ? {} : { owner }),
    pins: own,
    writtenPins,
    thirdParty: [...shipped, ...extraShipped],
  };
  const manifestOp: Op = {
    path: '.zforge/MANIFEST.json', managed: false,
    content: Buffer.from(JSON.stringify(sortKeys(manifest), null, 2) + '\n'),
  };
  const mExisting = readExisting(manAbs, manifestOp.path);
  decided.push({ op: manifestOp, action: mExisting?.equals(manifestOp.content) ? 'unchanged' : 'write', abs: manAbs });

  // A pin of an action the workflow does not use (a tool action without its tool) is kept, with nothing to say about the file.
  const uses = (ref: string): boolean => [wfText, wfKept ? wfExisting! : ''].some((t) => t.includes(`uses: ${actionRef(ref)[0]}@`));
  for (const [ref, sha] of Object.entries(own)) {
    if (!(Object.values(PINNED_ACTIONS) as string[]).includes(ref)) {
      result.warnings.push(`.zforge/MANIFEST.json: your pin of ${ref} (${sha}) is for a ref this release does not use; it is kept there, and --pins shipped drops it`);
    } else if (uses(ref) && (given === undefined || given === 'shipped' || given[ref] === undefined)) {
      const name = actionRef(ref)[0];
      if (!wfKept) result.warnings.push(`${wfPath}: the pinned version of ${name} (${sha}) was kept; --pins shipped takes the reviewed ones (--pins <file.json> sets others)`);
      // A kept file takes other pins only when it is written again.
      else if (inFile[ref] === sha) result.warnings.push(`${wfPath}: the pinned version of ${name} (${sha}) was kept; --pins shipped with --force, which overwrites local edits, takes the reviewed ones`);
      else result.warnings.push(`${wfPath}: your pin of ${name} (${sha}) is remembered, but the file was left as is; --force, which overwrites local edits, writes it (with --pins shipped, the reviewed ones)`);
    }
  }
  const stillTags = actionsOnTags(wfKept ? wfExisting! : wfText);
  if (stillTags.length > 0) {
    result.warnings.push(`workflow actions are pinned by tag, not commit SHA: ${stillTags.join(', ')}; supply --pins <file.json> (${DOCS}/guides/set-up-by-hand.md#action-pins) before production use`);
  }

  // All validation is done; write.
  for (const d of decided) {
    if (d.action === 'write') {
      let mode = d.op.mode;
      if (mode === undefined) {
        try {
          mode = statSync(d.abs).mode & 0o777;
        } catch {
          mode = 0o644;
        }
      }
      atomicWrite(d.abs, d.op.content, mode);
      result.written.push(d.op.path);
    } else if (d.action === 'unchanged') {
      if (d.op.mode !== undefined && (statSync(d.abs).mode & 0o777) !== d.op.mode) chmodSync(d.abs, d.op.mode);
      result.unchanged.push(d.op.path);
    } else {
      result.skipped.push(d.op.path);
    }
  }
  for (const path of removals) {
    unlinkSync(safePath(root, path));
    result.removed.push(path);
  }
  result.next.push('see every setting and what is still missing: node .zforge/zforge.mjs settings --remote --repo <owner>/<repo>');
  result.next.push('commit these files, merge them to the default branch, then run `zforge check`');
  return result;
}

const sha256Of = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

export interface AddProfileResult { path: string; sha256: string; written: boolean }

/** Copies <coreDir>/profiles/<name>.yaml to <target>/zforge-packs/profiles/<name>.yaml. An existing file with other bytes is kept unless force. */
export function addProfile(o: { target: string; name: string; coreDir?: string; force?: boolean }): AddProfileResult {
  if (!NAME_RE.test(o.name)) throw new Error(`profile name ${JSON.stringify(o.name)} must match ^[a-z][a-z0-9-]{0,30}$`);
  const src = join(o.coreDir ?? join(zforgeRoot(), 'core'), 'profiles', `${o.name}.yaml`);
  if (!existsSync(src)) throw new Error(`no shipped profile ${o.name}`);
  const bytes = readFileSync(src);
  const dest = safePath(realpathSync(o.target), `zforge-packs/profiles/${o.name}.yaml`);
  const existing = readExisting(dest, `zforge-packs/profiles/${o.name}.yaml`);
  if (existing !== undefined && !o.force) return { path: dest, sha256: sha256Of(existing), written: false };
  if (existing !== undefined && existing.equals(bytes)) return { path: dest, sha256: sha256Of(bytes), written: false };
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, bytes);
  return { path: dest, sha256: sha256Of(bytes), written: true };
}

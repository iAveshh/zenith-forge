import { identityOf, type Identity } from '../github/identity.js';
import { commitIdentity } from '../github/app.js';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { loadConfig } from '../config/load.js';
import type { ZforgeConfig, Tier } from '../config/schema.js';
import type { EvidenceFolder } from '../evidence/folder.js';

export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/** A blocked/invalid/missing result: reasons go to stderr, exit 1. */
export class Blocked extends Error {
  constructor(
    message: string,
    readonly lines: string[] = [],
  ) {
    super(message);
    this.name = 'Blocked';
  }
}

export type OptSpec = Record<string, { type: 'string' | 'boolean'; multiple?: boolean }>;

export function parse(argv: string[], options: OptSpec): Record<string, string | boolean | undefined> {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { config: { type: 'string' }, ...options },
      allowPositionals: true,
      strict: true,
    });
    if (positionals.length > 0) throw new UsageError(`unexpected argument: ${positionals[0]}`);
    return values as Record<string, string | boolean | undefined>;
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError((e as Error).message);
  }
}

/** As parse, for a command that takes at most one positional argument (`zforge run <change-id>`). */
export function parseWithPositional(argv: string[], options: OptSpec): { values: Record<string, string | boolean | undefined>; positional: string | undefined } {
  try {
    const { values, positionals } = parseArgs({
      args: argv,
      options: { config: { type: 'string' }, ...options },
      allowPositionals: true,
      strict: true,
    });
    if (positionals.length > 1) throw new UsageError(`unexpected argument: ${positionals[1]}`);
    return { values: values as Record<string, string | boolean | undefined>, positional: positionals[0] };
  } catch (e) {
    if (e instanceof UsageError) throw e;
    throw new UsageError((e as Error).message);
  }
}

export function required(values: Record<string, unknown>, name: string): string {
  const v = values[name];
  if (typeof v !== 'string' || v === '') throw new UsageError(`--${name} is required`);
  return v;
}

export function parseTier(v: string, flag = 'tier'): Tier {
  if (v === 'low' || v === 'medium' || v === 'high') return v;
  throw new UsageError(`--${flag} must be low, medium or high`);
}

/** The optional `--tier` of a trusted command: undefined when absent, else low, medium or high. */
export function tierFlag(v: unknown): Tier | undefined {
  if (v === undefined) return undefined;
  return parseTier(typeof v === 'string' ? v : '');
}

export function parseChangeId(v: string): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v)) throw new UsageError(`invalid --change id "${v}"`);
  return v;
}

export function parsePr(v: string): number {
  if (!/^[1-9][0-9]*$/.test(v)) throw new UsageError(`--pr must be a positive integer`);
  return Number(v);
}

export function csv(v: unknown): string[] {
  return typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : [];
}

export function config(values: Record<string, unknown>): ZforgeConfig {
  return loadConfig(typeof values['config'] === 'string' ? values['config'] : './zforge.yaml');
}

/**
 * zforge's App, from the config the command was given (the workflow passes the default branch's). A config that cannot
 * be read names no App, so only the workflow's bot is zforge.
 */
export function identityFrom(values: Record<string, unknown>): Identity {
  try {
    return identityOf(config(values));
  } catch {
    return {};
  }
}

/**
 * Who zforge's own commits are by, from the config of the default branch (--config, else ZFORGE_CONFIG, the trusted
 * copy). The workspace's file is never read for it; a config that cannot be read names no App.
 */
export function commitIdentityFrom(values: Record<string, unknown>): ReturnType<typeof commitIdentity> {
  const path = typeof values['config'] === 'string' ? values['config'] : process.env['ZFORGE_CONFIG'];
  try {
    return commitIdentity(path === undefined || path === '' ? undefined : loadConfig(path));
  } catch {
    return commitIdentity(undefined);
  }
}

export function folderFor(values: Record<string, unknown>): EvidenceFolder {
  const changeId = parseChangeId(required(values, 'change'));
  const base = typeof values['evidence-dir'] === 'string' ? values['evidence-dir'] : 'zforge-evidence';
  return { root: resolve(base, changeId), changeId };
}

/** The tier recorded at `evidence init`; never taken from a flag afterwards. */
export function tierFromMeta(folder: EvidenceFolder): Tier {
  try {
    const t = (JSON.parse(readFileSync(resolve(folder.root, 'meta.json'), 'utf8')) as { tier?: unknown } | null)?.tier;
    if (t === 'low' || t === 'medium' || t === 'high') return t;
  } catch {
    /* fall through */
  }
  throw new Blocked('meta.json (unreadable)', ['meta.json (unreadable)']);
}

/** Refuses to write into a change that was never initialised (no meta.json). */
export function requireInitialised(folder: EvidenceFolder): void {
  if (!existsSync(resolve(folder.root, 'meta.json'))) {
    const m = 'change not initialised: run evidence init';
    throw new Blocked(m, [m]);
  }
}

export const COMMON_OPTS: OptSpec = {
  change: { type: 'string' },
  'evidence-dir': { type: 'string' },
};

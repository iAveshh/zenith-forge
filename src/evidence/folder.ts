import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, relative, resolve, dirname, sep } from 'node:path';
import type { AuthKind, Gate, Harness, Tier } from '../config/schema.js';
import { scrubSecrets } from './scrub.js';

export interface EvidenceFolder {
  root: string;
  changeId: string;
}

function within(base: string, target: string): string {
  const full = resolve(base, target);
  const rel = relative(resolve(base), full);
  if (rel === '' || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel) || isAbsolute(target)) {
    throw new Error(`Path escapes evidence folder: ${target}`);
  }
  return full;
}

/** The documentation standard a change was opened under; 0 is from before there was one. */
export type DocStandard = 0 | 1 | 2 | 3;

/**
 * The documentation-standard marker of a parsed meta.json: 1, 2 or 3 when the change was opened under that standard
 * (`evidence init` writes `docStandard: 3`; 2 adds a pr.md line per acceptance criterion, 3 the two forms of an open
 * question), else 0 (changes opened before it keep working unchecked).
 */
export function docStandardOf(meta: unknown): DocStandard {
  const v = typeof meta === 'object' && meta !== null ? (meta as { docStandard?: unknown }).docStandard : undefined;
  return v === 1 || v === 2 || v === 3 ? v : 0;
}

/** The marker of a folder's meta.json (0 when missing or unreadable). */
export function folderDocStandard(folder: EvidenceFolder): DocStandard {
  try {
    return docStandardOf(JSON.parse(readFileSync(resolve(folder.root, 'meta.json'), 'utf8')));
  } catch {
    return 0;
  }
}

export function createEvidenceFolder(
  baseDir: string,
  changeId: string,
  meta: { zforgeVersion: string; harness: Harness | null; auth?: AuthKind | null; model?: string; tier: Tier; gates?: Gate[]; docStandard?: 1 | 2 | 3 },
): EvidenceFolder {
  if (/[\\/]/.test(changeId)) throw new Error(`Invalid changeId: ${changeId}`);
  const root = within(baseDir, changeId);
  mkdirSync(root, { recursive: true });
  const folder = { root, changeId };
  writeEvidence(folder, 'meta.json', JSON.stringify(meta, null, 2));
  return folder;
}

export function writeEvidence(
  folder: EvidenceFolder,
  name: string,
  content: string,
  secretValues: string[] = [],
): string {
  const path = within(folder.root, name);
  // Symlink escape check: the deepest existing ancestor of the target's parent must
  // resolve inside the folder root (checked before mkdir so nothing is created outside).
  let anc = dirname(path);
  while (!existsSync(anc)) anc = dirname(anc);
  const realRoot = realpathSync(folder.root);
  const realAnc = realpathSync(anc);
  const rel = relative(realRoot, realAnc);
  if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error(`Path escapes evidence folder: ${name}`);
  }
  // lstat (not existsSync) so a dangling symlink is caught too. Check-then-write is racy; assumes no concurrent attacker.
  try {
    if (lstatSync(path).isSymbolicLink()) throw new Error(`Path escapes evidence folder: ${name}`);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, scrubSecrets(content, secretValues));
  return path;
}

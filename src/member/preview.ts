// `--preview` and `--expect` of the commands that open a pull request. A preview is a dry run that ends with what it
// showed as one line of JSON, with a digest of the result. `--expect` with that digest does the real run, and nothing is
// pushed when the result is no longer the previewed one. Nothing is kept between the two runs.
import { createHash } from 'node:crypto';
import type { FullRunner } from '../cli/runner.js';
import { plain } from '../cli/settings.js';
import { ProjectError, WrongUse } from './project.js';
import { git, stage, type Clone } from './propose.js';

export interface Preview { digest: string; repo: string; title: string; changes: { name: string; old: string; new: string }[]; lowers: string[]; reach: string[] }

/** Wrong use, said before anything is read. */
export function checkPreviewOptions(preview: boolean, expected: string | undefined): void {
  if (expected === undefined) return;
  if (preview) throw new WrongUse('give --preview or --expect, not both');
  if (!/^[0-9a-f]{64}$/.test(expected)) throw new WrongUse('--expect takes the digest of a preview: 64 hex characters');
}

export const previewDigest = (o: { repo: string; sha: string; branch: string; title: string; tree: string }): string =>
  createHash('sha256').update(JSON.stringify([o.repo, o.sha, o.branch, o.title, o.tree])).digest('hex');

export function checkExpected(expected: string | undefined, digest: string): void {
  if (expected !== undefined && expected !== digest) throw new ProjectError('this is not what was previewed: the project changed since then. Preview it again');
}

/** git's id of the tree that the commit of these files would have: it covers content, file modes and links. */
export async function treeOf(c: Clone, files: string[], run: FullRunner): Promise<string> {
  const added = await stage(c, files, run);
  const tree = added.exitCode === 0 ? await git(run, c.dir, ['write-tree']) : added;
  if (tree.exitCode !== 0) throw new ProjectError(`could not add the files: ${plain(tree.stderr.trim().split('\n').pop() ?? '')}`);
  return tree.stdout.trim();
}

/** The last line of a preview. */
export const previewLine = (preview: Preview): string => JSON.stringify({ preview });

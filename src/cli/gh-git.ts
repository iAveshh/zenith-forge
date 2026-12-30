/** git in a bare repository of zforge's own, with the project's repository as `origin`. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bareGit, type RunGit } from '../git/branch-update.js';
import type { commitIdentity } from '../github/app.js';
import { UsageError } from './context.js';

/** `gitDir` is made when missing, and gets `origin` when it has none. git signs in with gh (the job's token). */
export async function ghGit(gitDir: string, repo: string, identity: ReturnType<typeof commitIdentity>): Promise<RunGit> {
  if (!gitDir.startsWith('/')) throw new UsageError('--git-dir must be an absolute path');
  const bare = bareGit(gitDir, identity.committer, identity.author);
  const made = existsSync(join(gitDir, 'HEAD'));
  // The workflow's fresh repository is there already, without a remote.
  if (!made || (await bare(['remote', 'get-url', 'origin'])).code !== 0) {
    const url = `${process.env['GITHUB_SERVER_URL'] ?? 'https://github.com'}/${repo}.git`;
    for (const args of [...(made ? [] : [['init', '-q', '--bare', gitDir]]), ['remote', 'add', 'origin', url]]) {
      if ((await bare(args)).code !== 0) throw new Error(`git ${args[0]} failed`);
    }
  }
  const helper = `credential.helper=!"\${ZFORGE_GH:-gh}" auth git-credential`;
  return (args) => bare(['-c', 'credential.helper=', '-c', helper, ...args]);
}

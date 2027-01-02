import { BOT_EMAIL } from '../bot.js';
import { hardenedGit } from './keys.js';
import type { ScanRecord } from './record.js';

/** The record files that only zforge's trusted code writes. What the agent writes (spec.md, pr.md ...) is scanned again. */
const TRUSTED = /^(security-scan\.json|checks\.json|cost\.json|ticket\.md|baseline\.json|network\.json|ai-review(-[a-z]+)?\.json|test-output\.txt|test-result\.json|deploy\.json)$/;
const COMMITS_MAX = 200;

/** True when every commit after the scanned one is zforge's and changes only trusted record files of this change. */
export async function scanCovered(record: ScanRecord | null, o: { gitDir: string; tip: string; change: string }): Promise<boolean> {
  if (record === null) return false;
  if (record.scannedTip === o.tip) return true;
  if (!/^[0-9a-f]{40}$/.test(o.tip)) return false;
  const git = hardenedGit(o.gitDir);
  const folder = `zforge-evidence/${o.change}/`;
  try {
    await git(['merge-base', '--is-ancestor', record.scannedTip, o.tip]);
    const commits = (await git(['rev-list', `${record.scannedTip}..${o.tip}`])).toString().split('\n').filter(Boolean);
    if (commits.length > COMMITS_MAX) return false;
    for (const c of commits) {
      const [by, subject] = (await git(['log', '-1', '--format=%ce%x00%s', c])).toString().trim().split('\0');
      if (by !== BOT_EMAIL) return false;
      // The deploy job saves no scan record, and records its own check before the deploy.
      const deploy = subject === `zforge: evidence for ${o.change} (deploy)`;
      const files = (await git(['diff-tree', '-r', '-m', '--root', '--no-renames', '--no-commit-id', '--name-only', '-z', c])).toString().split('\0').filter(Boolean);
      if (!files.every((f) => f.startsWith(folder) && (TRUSTED.test(f.slice(folder.length)) || (deploy && f.slice(folder.length) === 'checkpoints.json')))) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** Whether `tip` differs from `from` outside zforge-evidence/; true when that cannot be told. */
export async function codeChanged(o: { gitDir: string; from: string; tip: string }): Promise<boolean> {
  try {
    const files = await hardenedGit(o.gitDir)(['diff-tree', '-r', '--no-renames', '--name-only', '-z', o.from, o.tip]);
    return files.toString().split('\0').some((f) => f !== '' && !f.startsWith('zforge-evidence/'));
  } catch {
    return true;
  }
}

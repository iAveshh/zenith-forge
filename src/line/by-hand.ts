/**
 * A word after a merge by hand (docs/superpowers/specs/2026-12-27-changes-that-meet-design.md, part 4): a person merged
 * a verified change and the default branch had moved since its tests. `zforge line step` calls it for a closed pull
 * request, after its usual work. Everything is read from Git and GitHub now; what cannot be read means nothing is
 * written, and `byHand` does not reject: its line for the log says why.
 */
import type { RunGit } from '../git/branch-update.js';
import { isGateRecord } from '../github/identity.js';
import { unsigned } from '../github/signature.js';
import { verifiedAt } from '../local/trusted-facts.js';
import { byHandComment } from './comments.js';
import { ensure, fetchTip, readAgain, type LineClient } from './step.js';

export interface Closed { pr: number; head: string; merge: string; merged: boolean; change: string }

const SHA = /^[0-9a-f]{40}$/;

const ok = async (git: RunGit, args: string[]): Promise<string> => {
  const r = await git(args);
  if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code})`);
  return r.stdout;
};

interface Commit { id: string; parents: string[]; key: string; at: number }

/** `key`: what a rebase keeps of a commit (author name, e-mail and date, and the subject). `at`: the committer date in seconds. */
async function commits(git: RunGit, args: string[]): Promise<Commit[]> {
  const out = await ok(git, ['log', '--date=raw', '--format=%H%x00%P%x00%an%x00%ae%x00%ad%x00%s%x00%ct%x00', ...args]);
  const f = out.split('\0');
  const list: Commit[] = [];
  for (let i = 0; i + 6 < f.length; i += 7) list.push({ id: f[i]!.trim(), parents: f[i + 1]!.split(' ').filter(Boolean), key: f.slice(i + 2, i + 6).join('\0'), at: Number(f[i + 6]) });
  return list;
}

/** The default branch just before `merge` took `head` in: by a merge commit, a rebase or a squash. */
async function mainBefore(git: RunGit, head: string, merge: string): Promise<string> {
  const [, first, second] = (await ok(git, ['rev-list', '--parents', '-n', '1', merge])).trim().split(' ');
  if (first === undefined) throw new Error('the merge commit has no parent');
  if (second !== undefined) {
    // Made the other way round (`git merge main` on the change's head, then pushed): main is the second parent.
    const holds = async (parent: string): Promise<boolean> => {
      const r = await git(['merge-base', '--is-ancestor', head, parent]);
      if (r.code !== 0 && r.code !== 1) throw new Error(`git merge-base failed (exit ${r.code})`);
      return r.code === 0;
    };
    return (await holds(first)) && !(await holds(second)) ? second : first;
  }
  const own = await commits(git, ['--no-merges', head, '--not', merge]);
  let base: string | undefined;
  if (own.length > 0) {
    // A rebase: the newest commits of main are the head's own, in any order; one dropped as empty has no partner.
    const used = new Set<Commit>();
    // GitHub replays all commits of a rebase merge at once: one committed well before `merge` was on main already,
    // also when it looks like one of the head's own (picked there and amended).
    const newest = await commits(git, ['--first-parent', `--max-count=${own.length}`, merge]);
    for (const c of newest) {
      if (newest[0]!.at - c.at > 600) break;
      const partner = own.find((o) => !used.has(o) && o.key === c.key);
      if (partner === undefined || c.parents.length !== 1) break;
      used.add(partner);
      base = c.parents[0];
    }
  }
  // None: a squash.
  return base ?? first;
}

/** The commits of main that the merged change was not tested with (oldest first); null: nothing to say. Rejects when it cannot tell. */
export async function untested(git: RunGit, o: { head: string; merge: string }): Promise<{ base: string; commits: string[] } | null> {
  if (![o.head, o.merge].every((s) => SHA.test(s))) throw new Error('head and merge must be full commit ids');
  await ensure(git, o.head);
  await ensure(git, o.merge);
  const base = await mainBefore(git, o.head, o.merge);
  const fork = (await ok(git, ['merge-base', o.head, base])).trim();
  const code = ['--', '.', ':(exclude)zforge-evidence'];
  const d = await git(['diff', '--quiet', fork, base, ...code]);
  if (d.code === 0) return null;
  if (d.code !== 1) throw new Error(`git diff failed (exit ${d.code})`);
  const list = (await ok(git, ['rev-list', '--first-parent', '--reverse', `${fork}..${base}`, ...code])).split('\n').filter((c) => SHA.test(c));
  return list.length === 0 ? null : { base, commits: list };
}

export interface ByHandDeps {
  gh: Pick<LineClient, 'issueComments' | 'comment'>;
  /** git in a bare repository whose `origin` is the repository. */
  git: RunGit;
  sleep(ms: number): Promise<void>;
}

/** Posts the comment when there is something to say. Resolves to a line for the log. */
export async function byHand(d: ByHandDeps, o: { closed: Closed; defaultBranch: string }): Promise<string> {
  const { pr, head, merge, merged, change } = o.closed;
  const nothing = (why: string): string => `${change}: ${why}; nothing to say`;
  if (!merged) return nothing('not merged');
  try {
    const main = await fetchTip(d.git, o.defaultBranch);
    // The branch may be deleted by now: GitHub keeps the head under the pull request.
    await ensure(d.git, head).catch(async () => {
      await d.git(['fetch', '-q', '--no-tags', 'origin', `refs/pull/${pr}/head`]);
      await ensure(d.git, head);
    });
    await ensure(d.git, merge);
    const on = await d.git(['merge-base', '--is-ancestor', merge, main]);
    if (on.code === 1) return nothing(`not merged into ${o.defaultBranch}`);
    if (on.code !== 0) throw new Error('git merge-base failed');
    const found = await untested(d.git, { head, merge });
    if (found === null) return nothing(`${o.defaultBranch} had not moved`);
    const text = async (args: string[]): Promise<string> => ok(d.git, args);
    if (!(await verifiedAt(text, head, change, found.base)).verified) return nothing('its code was not verified');
    const posted = (await readAgain(d.sleep, () => d.gh.issueComments(pr), () => false)).filter(isGateRecord).map((c) => unsigned(c.body));
    if (posted.some((c) => c.startsWith(`<!-- zforge:line-by-hand ${merge} -->`))) return `${change}: the merge by hand was said before`;
    await d.gh.comment(pr, byHandComment({ merge, defaultBranch: o.defaultBranch, commits: found.commits }));
    return `${change}: merged by hand without a test with the newest ${o.defaultBranch}; said on the pull request`;
  } catch (e) {
    return `${change}: the merge by hand could not be looked at (${(e as Error).message.split('\n')[0]}); nothing is written`;
  }
}

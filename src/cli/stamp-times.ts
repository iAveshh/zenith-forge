/**
 * `zforge stamp-times --change <id> --tip <sha> --git-dir <repo> <file>...` (the stamp of a local change): for each
 * named record, the time (Unix seconds) its present text reached GitHub, one `<file> <time>` line each. That is the
 * oldest push in the unbroken run, back from `tip`, of GitHub's activity log of zforge/<id> that left the file with
 * the text it has on `tip`. So a text changed and put back counts from when it came back. Commit dates, which a pusher
 * writes, are not used. Any doubt (log unreadable, late or with a gap, the start of the run further back than 100
 * pushes, a commit unreadable): no line, and the stamp keeps the time of its run.
 * env: GITHUB_REPOSITORY, GH_TOKEN.
 */
import { parseArgs } from 'node:util';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { readAgain } from '../line/step.js';
import { parseChangeId, required, UsageError } from './context.js';
import { spawnRunner } from './runner.js';

const FILES = ['spec.md', 'plan.md', 'ticket.md'];
/** A run of one text that starts further back than this is not looked through. */
export const STAMP_PUSHES = 100;
const SHA = /^[0-9a-f]{40}$/;

export async function stampTimesCmd(argv: string[], run: CommandRunner = spawnRunner, env: NodeJS.ProcessEnv = process.env,
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { change: { type: 'string' }, tip: { type: 'string' }, 'git-dir': { type: 'string' } } });
  const id = parseChangeId(required(values, 'change'));
  const tip = required(values, 'tip');
  const dir = required(values, 'git-dir');
  if (!SHA.test(tip) || !positionals.every((f) => FILES.includes(f))) throw new UsageError(`--tip must be a commit sha, and the files ${FILES.join(', ')}`);
  const gh = new GhCliClient(run, env['GITHUB_REPOSITORY'] ?? '');
  /** The file's blob at `commit`; null when it has no regular file there. Throws when the commit cannot be read. */
  const blobAt = async (file: string, commit: string): Promise<string | null> => {
    const r = await run('git', [`--git-dir=${dir}`, 'ls-tree', commit, '--', `zforge-evidence/${id}/${file}`]);
    if (r.exitCode !== 0) throw new Error(`${commit} cannot be read`);
    return /^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(r.stdout)?.[1] ?? null;
  };
  try {
    // The log can lag behind a push: read it again while its newest entry is not the tip.
    const pushes = await readAgain(sleep, () => gh.branchActivity(`zforge/${id}`), (p) => p[0]?.after !== tip);
    if (pushes[0]?.after !== tip) return 0;
    for (const file of positionals) {
      try {
        const blob = await blobAt(file, tip);
        if (blob === null) continue;
        let newer = Infinity;
        for (let i = 0; i < Math.min(pushes.length, STAMP_PUSHES); i++) {
          const p = pushes[i]!;
          const at = Date.parse(p.at);
          // Newest first, each push following on the one before.
          if (!(at <= newer) || (i > 0 && p.after !== pushes[i - 1]!.before)) break;
          newer = at;
          if (/^0{40}$/.test(p.before) || (await blobAt(file, p.before)) !== blob) {
            process.stdout.write(`${file} ${Math.floor(at / 1000)}\n`);
            break;
          }
        }
      } catch (e) {
        process.stderr.write(`::warning::when ${file} reached GitHub could not be read: ${(e as Error).message.split('\n', 1)[0]}\n`);
      }
    }
  } catch (e) {
    process.stderr.write(`::warning::the activity log of zforge/${id} could not be read: ${(e as Error).message.split('\n', 1)[0]}\n`);
  }
  return 0;
}

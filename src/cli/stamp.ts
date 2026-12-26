/**
 * `zforge stamp --change <id> --tip <sha> --git-dir <repo> [--line <trailer>] <file>...` (the stamp of a local change):
 * makes the empty stamp commits on `tip` in <repo> and prints the last one; the workflow pushes it. Each named record
 * gets a commit of its own, dated when its present text reached GitHub: the oldest push in the unbroken run, back from
 * `tip`, of GitHub's activity log of zforge/<id> that left the file with the text it has on `tip`. So a text changed
 * and put back counts from when it came back. Commit dates, which a pusher writes, are not used. Any doubt (log
 * unreadable, late or with a gap, the start of the run further back than 100 pushes, a commit unreadable): no such
 * date, and the file is named in one last commit with the date of the run, which also carries --line.
 * env: GITHUB_REPOSITORY, GH_TOKEN.
 */
import { parseArgs } from 'node:util';
import { BOT_EMAIL, BOT_NAME } from '../bot.js';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { readAgain } from '../line/step.js';
import { parseChangeId, required, UsageError } from './context.js';
import { spawnRunner } from './runner.js';

const FILES = ['spec.md', 'plan.md', 'ticket.md'];
/** A run of one text that starts further back than this is not looked through. */
export const STAMP_PUSHES = 100;
const SHA = /^[0-9a-f]{40}$/;

export async function stampCmd(argv: string[], run: CommandRunner = spawnRunner, env: NodeJS.ProcessEnv = process.env,
  sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))): Promise<number> {
  const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: { change: { type: 'string' }, tip: { type: 'string' }, 'git-dir': { type: 'string' }, line: { type: 'string' } } });
  const id = parseChangeId(required(values, 'change'));
  const tip = required(values, 'tip');
  const dir = required(values, 'git-dir');
  if (!SHA.test(tip) || !positionals.every((f) => FILES.includes(f))) throw new UsageError(`--tip must be a commit sha, and the files ${FILES.join(', ')}`);
  const gh = new GhCliClient(run, env['GITHUB_REPOSITORY'] ?? '');
  // Git in <repo> only: the caller's GIT_COMMON_DIR (tcli sets the workspace's) would read and write objects there.
  const git = (args: string[], set: string[] = []): ReturnType<CommandRunner> =>
    run('env', ['-u', 'GIT_DIR', '-u', 'GIT_COMMON_DIR', '-u', 'GIT_OBJECT_DIRECTORY', '-u', 'GIT_WORK_TREE', ...set, 'git', `--git-dir=${dir}`, ...args]);
  /** The file's blob at `commit`; null when it has no regular file there. Throws when the commit cannot be read. */
  const blobAt = async (file: string, commit: string): Promise<string | null> => {
    const r = await git(['ls-tree', commit, '--', `zforge-evidence/${id}/${file}`]);
    if (r.exitCode !== 0) throw new Error(`${commit} cannot be read`);
    return /^100(?:644|755) blob ([0-9a-f]{40})\t/.exec(r.stdout)?.[1] ?? null;
  };
  const times = new Map<string, number>();
  try {
    // The log can lag behind a push: read it again while its newest entry is not the tip.
    const pushes = await readAgain(sleep, () => gh.branchActivity(`zforge/${id}`), (p) => p[0]?.after !== tip);
    for (const file of pushes[0]?.after === tip ? positionals : []) {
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
            times.set(file, Math.floor(at / 1000));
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
  const who = ['AUTHOR', 'COMMITTER'].flatMap((w) => [`GIT_${w}_NAME=${BOT_NAME}`, `GIT_${w}_EMAIL=${BOT_EMAIL}`]);
  let parent = tip;
  const commit = async (lines: string[], at?: number): Promise<void> => {
    const date = at === undefined ? [] : [`GIT_COMMITTER_DATE=@${at} +0000`];
    const r = await git(['commit-tree', `${tip}^{tree}`, '-p', parent, '-m', `zforge: stamp for ${id}`, '-m', lines.join('\n')], [...who, ...date]);
    parent = r.stdout.trim();
    if (r.exitCode !== 0 || !SHA.test(parent)) throw new Error('the stamp commit could not be made');
  };
  for (const [file, at] of times) await commit([`Zforge-Evidence-Changed: ${file}`], at);
  const rest = positionals.filter((f) => !times.has(f));
  const last = [...(rest.length > 0 ? [`Zforge-Evidence-Changed: ${rest.join(' ')}`] : []), ...(values.line ? [values.line] : [])];
  if (last.length > 0) await commit(last);
  process.stdout.write(`${parent}\n`);
  return 0;
}

/**
 * `zforge doc-times --change <id> --tip <sha> --base <sha> --git-dir <repo>` (evidence_times): prints
 * `<ticket>,<spec>,<plan>`, the time an approval must be later than for each document on `tip` in <repo> (empty: none),
 * see docTimes. Exit 1 when the activity log of zforge/<id> cannot tell.
 * env: GITHUB_REPOSITORY, GH_TOKEN.
 */
import { parseArgs } from 'node:util';
import { GhCliClient, type CommandRunner } from '../github/client.js';
import { docTimes } from '../local/trusted-facts.js';
import { parseChangeId, required, UsageError } from './context.js';
import { spawnRunner } from './runner.js';
import { gitDirRunner } from './stamp.js';

export async function docTimesCmd(argv: string[], run: CommandRunner = spawnRunner, env: NodeJS.ProcessEnv = process.env,
  sleep?: (ms: number) => Promise<void>): Promise<number> {
  const { values } = parseArgs({ args: argv, options: { change: { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, 'git-dir': { type: 'string' } } });
  const id = parseChangeId(required(values, 'change'));
  const tip = required(values, 'tip');
  const base = required(values, 'base');
  if (![tip, base].every((s) => /^[0-9a-f]{40}$/.test(s))) throw new UsageError('--tip and --base must be commit shas');
  const inDir = gitDirRunner(run, required(values, 'git-dir'));
  const git = async (args: string[]): Promise<string> => {
    const r = await inDir(args);
    if (r.exitCode !== 0) throw new Error(`git ${args[0]} failed`);
    return r.stdout;
  };
  try {
    const t = await docTimes({ git, gh: new GhCliClient(run, env['GITHUB_REPOSITORY'] ?? ''), tip, base, changeId: id, ...(sleep === undefined ? {} : { sleep }) });
    process.stdout.write(`${[t['ticket.md'], t['spec.md'], t['plan.md']].map((v) => v ?? '').join(',')}\n`);
    return 0;
  } catch (e) {
    process.stderr.write(`::warning::${(e as Error).message.split('\n', 1)[0]}\n`);
    return 1;
  }
}

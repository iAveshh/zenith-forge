/**
 * `zforge numbers ...` (trusted, workflow only). `note --git-dir <repo> --tip <sha> --base <sha> --change <id> --stage
 * <stage> --repo R --config <file>` prints what the stage's agent is told of numbered files, or nothing. Any failure
 * prints nothing and warns: a note stops no run.
 *
 * `deploy --git-dir <repo> --tip <sha> --change <id> --default-branch <b> --repo R --pr n --config <file>` looks at the
 * numbers right before a deploy. Prints `none` (no numbered file), `began <commit>` (the record that this deploy begins,
 * pushed on the tip) or `stop` (why was posted). Any other end is a failure. After `stop` and after a failure nothing is
 * deployed.
 */
import { GhCliClient } from '../github/client.js';
import { voiceFromEnv } from '../github/voice.js';
import { isGateRecord } from '../github/identity.js';
import { postOnce } from '../github/relations.js';
import { deployNumbers } from '../numbers/deploy.js';
import { deployCommit } from '../numbers/git.js';
import { numbersNote } from '../numbers/update.js';
import { commitIdentityFrom, config, parse, parsePr, required, UsageError } from './context.js';
import { ghGit } from './gh-git.js';
import { spawnRunner } from './runner.js';

export async function numbersNoteCommand(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, tip: { type: 'string' }, base: { type: 'string' }, change: { type: 'string' }, stage: { type: 'string' }, repo: { type: 'string' },
  });
  const [tip, base, changeId, stage, repo] = ['tip', 'base', 'change', 'stage', 'repo'].map((k) => required(v, k)) as [string, string, string, string, string];
  if (!/^[0-9a-f]{40}$/.test(tip) || !/^[0-9a-f]{40}$/.test(base)) throw new UsageError('--tip and --base must be full commit ids');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(changeId)) throw new UsageError('--change must be a change id');
  const cfg = config(v);
  try {
    if (cfg.numberedFiles.length === 0) return 0;
    const git = await ghGit(required(v, 'git-dir'), repo, commitIdentityFrom(v));
    const note = await numbersNote({ git, gh: new GhCliClient(spawnRunner, repo, voiceFromEnv()) }, { tip, base, changeId, stage, config: cfg });
    process.stdout.write(note === '' ? '' : `${note}\n`);
  } catch (e) {
    process.stderr.write(`::warning::the numbered files could not be read for the prompt: ${(e as Error).message.split('\n')[0]}\n`);
  }
  return 0;
}

export async function numbersDeployCommand(argv: string[]): Promise<number> {
  const v = parse(argv, {
    'git-dir': { type: 'string' }, tip: { type: 'string' }, change: { type: 'string' }, 'default-branch': { type: 'string' }, repo: { type: 'string' }, pr: { type: 'string' },
  });
  const [tip, changeId, defaultBranch, repo] = ['tip', 'change', 'default-branch', 'repo'].map((k) => required(v, k)) as [string, string, string, string];
  if (!/^[0-9a-f]{40}$/.test(tip)) throw new UsageError('--tip must be a full commit id');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(changeId)) throw new UsageError('--change must be a change id');
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(defaultBranch) || defaultBranch.includes('..')) throw new UsageError('invalid --default-branch');
  const pr = parsePr(required(v, 'pr'));
  const cfg = config(v);
  const say = (line: string): number => {
    process.stdout.write(`${line}\n`);
    return 0;
  };
  if (cfg.numberedFiles.length === 0) return say('none');
  const git = await ghGit(required(v, 'git-dir'), repo, commitIdentityFrom(v));
  const gh = new GhCliClient(spawnRunner, repo, voiceFromEnv());
  const out = async (args: string[]): Promise<string> => {
    const r = await git(args);
    if (r.code !== 0) throw new Error(`git ${args[0]} failed (exit ${r.code})`);
    return r.stdout.trim();
  };
  const branch = `refs/heads/zforge/${changeId}`;
  // The default branch as it is now, not as it was when this job started.
  await out(['fetch', '-q', '--no-tags', 'origin', `+refs/heads/${defaultBranch}:refs/zforge-deploy/base`, `+${branch}:refs/zforge-deploy/tip`]);
  const o = { base: await out(['rev-parse', 'refs/zforge-deploy/base']), changeId, config: cfg, pr, defaultBranch };
  const stop = async (text: string): Promise<number> => {
    // As `deploy-waiting`: a stranger who writes the marker first hides nothing.
    await postOnce({ issueComments: async (n) => (await gh.issueComments(n)).filter(isGateRecord), comment: (n, b) => gh.comment(n, b) }, pr, text);
    return say('stop');
  };
  const before = await deployNumbers({ git, gh }, { ...o, tip });
  if (before.kind === 'none') return say('none');
  if (before.kind === 'stop') return stop(before.text);
  const record = await deployCommit(git, { tip, changeId });
  // The lease: a push of anyone else since the job read the branch refuses the record.
  await out(['push', '-q', `--force-with-lease=${branch}:${tip}`, 'origin', `${record}:${branch}`]);
  // Once more: another change's deploy may have begun meanwhile with the same number.
  const after = await deployNumbers({ git, gh }, { ...o, tip: record });
  return after.kind === 'stop' ? stop(after.text) : say(`began ${record}`);
}

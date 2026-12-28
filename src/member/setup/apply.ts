// The GitHub changes of `zforge setup`: listing them, the one question, and making them.
import type { OnTerminal } from '../../cli/runner.js';
import { plain } from '../../cli/settings.js';
import { approverWords } from '../../config/schema.js';
import { make, type Change, type Look, type Made } from '../github-setup.js';
import { say } from '../rewrite.js';
import { writing, type Context } from './context.js';
import { ask, yesNo } from './questions.js';

// ---------- GitHub ----------

/** What is there and stays, what could not be read, and the changes. */
function showLeft(found: Look): void {
  if (found.differs.length > 0) {
    say('\nAlready there and left as it is (I only add):');
    for (const d of found.differs) say(`  ! ${d.what}\n    ${d.link}`);
  }
  if (found.unknown.length > 0) {
    say('\nI could not read these with your login. Check them, or set them:');
    for (const u of found.unknown) say(`  ? ${u}`);
  }
}

/** Half a line on why, for a person who does not know zforge. `approvers`: specPlanApprovers, when not any writer. */
function why(change: Change, approvers: readonly string[] | undefined): string {
  const who = approvers === undefined ? 'you add it' : `${approverWords(approvers)} adds it`;
  const labels: Record<string, string> = {
    'label zforge': 'put it on an issue to start zforge',
    'label zforge:spec-approved': `${who} to approve the spec: the written description of what will be built`,
    'label zforge:plan-approved': `${who} to approve the plan: how it will be built`,
    'label zforge:deploy-approved': 'you add it to approve a deploy',
    'label zforge:local': "marks work built on a member's computer",
    'label zforge:ai-review-override': 'you add it to accept a change although the AI reviewer, a second agent, still objects',
    'label zforge:small': "you add it to a small ticket to skip the plan and the builder's own check",
  };
  if (change.kind === 'actions') return '  (zforge opens its pull requests this way)';
  if (change.kind === 'environment') return "  (GitHub holds the deploy's approval and secrets there)";
  return change.kind === 'label' && labels[change.what] !== undefined ? `  (${labels[change.what]!})` : '';
}

const listed = (changes: Change[], approvers?: readonly string[]): string => changes.map((c) => `  + ${c.what}${why(c, approvers)}`).join('\n');

const added = (changes: Change[], approvers?: readonly string[]): string => changes.map((c) => `  + ${c.what}${why(c, approvers)}${c.kind === 'secret' && c.line !== undefined ? `\n    ${c.line}` : ''}`).join('\n');

/** The one question when there is no GitHub setting to change. `--yes` accepts it. */
async function openIt(x: Context): Promise<boolean> {
  return await yesNo(x, 'Open the pull request?', 'y', '--yes to open it');
}

/** Lists the changes and asks once. `pull`: a pull request follows, and the question covers it too. */
export async function goAhead(x: Context, found: Look, forAdmin: string, pull: boolean, approvers?: readonly string[]): Promise<'make' | 'admin' | 'none' | 'no'> {
  showLeft(found);
  const dry = x.flags['dry-run'] === true;
  if (!x.admin) {
    say(`\nYour login is not an admin of ${x.p.repo}, so I change no GitHub setting. ${forAdmin}`);
    if (found.changes.length > 0) say(added(found.changes, approvers));
    return pull && !dry && !await openIt(x) ? 'no' : 'admin';
  }
  if (found.changes.length === 0) return pull && !dry && !await openIt(x) ? 'no' : 'none';
  say(`\nI will change these GitHub settings with your login. I only add:\n${listed(found.changes, approvers)}`);
  if (dry) return 'no';
  if (x.flags['yes-github'] === true) return 'make';
  const question = pull ? "Make these changes and open the pull request with zforge's files? [y/N] " : 'Go ahead? [y/N] ';
  const answer = await ask(x, question, '--yes-github to accept the GitHub changes listed above');
  return /^y(es)?$/i.test(answer) ? 'make' : 'no';
}

export interface Done { made: Change[]; failed?: Made['failed']; left: Change[]; refused: Made['refused']; noSecret: string[]; unreadSecret: string[] }
export const nothingDone = (): Done => ({ made: [], left: [], refused: [], noSecret: [], unreadSecret: [] });

/** What to paste, with how it starts, so that an API key and a subscription token are not mixed up. */
const WHERE: Record<string, string> = {
  ANTHROPIC_API_KEY: 'your Anthropic API key (it starts with `sk-ant-api`)',
  CLAUDE_CODE_OAUTH_TOKEN: 'the token that `claude setup-token` printed (it starts with `sk-ant-oat`)',
};

/** Makes the changes: everything else first, then each secret, which gh asks for on the member's terminal. */
export async function apply(x: Context, all: Change[]): Promise<Done> {
  const progress = writing(x);
  const changes = all.map((c): Change => ({
    ...c,
    make: async (run, terminal) => {
      progress.now = c.what;
      try {
        await c.make(run, terminal);
        progress.made.push(c.what);
      } finally {
        delete progress.now;
      }
    },
  }));
  const first = await make(changes.filter((c) => c.kind !== 'secret'), x.run, x.terminal);
  const done: Done = { ...nothingDone(), made: first.made, left: first.left, refused: first.refused, ...(first.failed === undefined ? {} : { failed: first.failed }) };
  if (first.made.length > 0) say(`\nDone: ${first.made.map((c) => (c.kind === 'rule' ? `rule "zforge: protect ${plain(x.p.defaultBranch)}"` : c.what)).join(', ')}.`);
  for (const note of first.notes) say(note);
  for (const r of first.refused) say(`\nNot allowed: ${r.change.what}\n  ${r.why}`);
  // gh cannot set a secret in an environment that was not made; the refusal says what to do.
  const noPlace = first.refused.filter((r) => r.change.kind === 'environment').map((r) => r.change.name);
  const secrets = changes.filter((c) => c.kind === 'secret' && (c.environment === undefined || !noPlace.includes(c.environment)));
  if (first.failed !== undefined) {
    done.left = [...first.left, ...secrets];
    done.noSecret = secrets.map((s) => s.name!);
    return done;
  }
  for (const secret of secrets) {
    if (!x.tty) {
      say(`\nThere is no terminal for gh to ask on. Set the secret yourself: ${secret.line!}`);
      done.noSecret.push(secret.name!);
      continue;
    }
    const where = WHERE[secret.name!] ?? 'its value';
    // Said only when gh is really asked: the secret may be there by now.
    const asking: OnTerminal = (file, args, env) => {
      say(`\n${secret.name!}: gh now asks for ${where}. It goes straight to GitHub; I never see it.`);
      return x.terminal(file, args, env);
    };
    const one = await make([secret], x.run, asking);
    done.made.push(...one.made);
    done.noSecret.push(...one.noSecret);
    done.unreadSecret.push(...one.unreadSecret);
    // gh that was left with Ctrl-C did not end its line.
    if (one.noSecret.length > 0) say('');
    for (const note of one.notes) say(note);
  }
  return done;
}

export function sayFailed(failed: NonNullable<Made['failed']>, left: Change[]): void {
  say(`\nStopped at: ${failed.change.what}\n  ${failed.why}`);
  if (left.length > 0) say(`Not done: ${left.map((c) => c.what).join('; ')}`);
}

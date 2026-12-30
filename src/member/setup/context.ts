// What the parts of `zforge setup` share: its flags, what it was started with and what it has written so far.
import { parseArgs } from 'node:util';
import type { FullRunner, OnTerminal } from '../../cli/runner.js';
import { DOCS } from '../../docs-url.js';
import type { InstallOptions } from '../../install/install.js';
import { SETUP_BRANCH as BRANCH } from '../check.js';
import type { Project } from '../project.js';
import { atStop } from '../temp.js';

export const SETUP_USAGE = `usage: zforge setup [--repo <owner>/<name>] [--client <name>] [--test <command>] [--install <command|none>] [--build <command|none>] [--agents <key|licence|local>]
  [--deploy <command|none>] [--environment <name>] [--deploy-approval <environment|label>] [--deploy-secret <NAME>]... [--owner <@owner>] [--reviewer <login>]... [--high-risk <path|none>]... [--numbered-files <yes|none>] [--yes] [--yes-github] [--dry-run]`;

export interface SetupDeps {
  /** For tests only: where the clone comes from, the zforge.mjs and the registry an install takes. */
  host?: string;
  cli?: string;
  registry?: string;
  /** One answer of the member; undefined when there is no terminal to ask on. */
  line?: (question: string) => Promise<string | undefined>;
  /** Runs a program on the member's terminal, and whether there is one on both sides. */
  terminal?: OnTerminal;
  tty?: boolean;
}

export type Answers = NonNullable<InstallOptions['answers']>;
export type Runs = Answers['runs'];

export const TITLE = 'zforge: set up';
export const NOTE = '`zforge setup` wrote this.';
export const FORM = '.github/ISSUE_TEMPLATE/zforge-change.yml';
export const KEY_PAGE = 'https://console.anthropic.com/settings/keys';
/** GitHub's limit for an environment. */
export const MAX_REVIEWERS = 6;
export const LOGIN = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/;
export { DOCS };
/** Plans that are known to have no required reviewers for a private repository. Any other plan is not guessed at. */
export const PLANS_WITHOUT_REVIEWERS = ['free', 'pro', 'team'];

const options = {
  repo: { type: 'string' }, client: { type: 'string' }, test: { type: 'string' }, install: { type: 'string' }, build: { type: 'string' },
  agents: { type: 'string' }, deploy: { type: 'string' }, environment: { type: 'string' }, 'deploy-approval': { type: 'string' }, 'deploy-secret': { type: 'string', multiple: true },
  owner: { type: 'string' }, reviewer: { type: 'string', multiple: true }, 'high-risk': { type: 'string', multiple: true }, 'numbered-files': { type: 'string' },
  yes: { type: 'boolean' }, 'yes-github': { type: 'boolean' }, 'dry-run': { type: 'boolean' },
} as const;

export const parse = (args: string[]) => parseArgs({ args, options });
export type Flags = ReturnType<typeof parse>['values'];

/** What is written to GitHub, to tell a person who stops the command in the middle. */
interface Progress { made: string[]; now?: string; pushed: boolean; release?: () => void }

export interface Context {
  p: Project;
  flags: Flags;
  run: FullRunner;
  deps: SetupDeps;
  terminal: OnTerminal;
  /** There is a terminal on both sides, so gh can ask for a secret. */
  tty: boolean;
  admin: boolean;
  private: boolean;
  ownerType: string;
  progress: Progress;
}

/** From the first write on: a signal says what was made. */
export function writing(x: Context): Progress {
  const g = x.progress;
  g.release ??= atStop(() => {
    process.stderr.write(`\n${[
      `Stopped while setting up. Made: ${g.made.join(', ') || 'no GitHub setting yet'}.`,
      ...(g.now === undefined ? [] : [`${g.now} may or may not be made.`]),
      ...(g.pushed ? [`The branch ${BRANCH} is on GitHub; its pull request may not be open yet.`] : []),
      'To go on, run `zforge setup` again: it does what is still missing.',
    ].join('\n')}\n`);
  });
  return g;
}

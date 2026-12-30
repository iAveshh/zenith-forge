/**
 * The voice: the token of the project's GitHub App (github.app), which only posts comments, reviews, review comments
 * and the pull request. Any failure of it falls back to the job token, and a record a gate reads never goes by it.
 */
import { randomBytes } from 'node:crypto';
import { parse } from 'yaml';
import { fullRunner } from '../cli/runner.js';
import type { CommandRunner } from './client.js';

export const VOICE_TOKEN_ENV = 'ZFORGE_GITHUB_VOICE_TOKEN';
/** The token lasts an hour; from 55 minutes on the job token speaks. */
const VOICE_SECONDS = 55 * 60;
/** One call that is not answered by then counts as no clear answer. */
const VOICE_LIMIT_MS = 60_000;

export interface Voice {
  /** Runs gh with the App's token. */
  run: CommandRunner;
  /** Runs gh with the job token and the same time limit: the look for a post that got no clear answer. */
  lookup?: CommandRunner;
  /** github.app.botId: how a post of the App is known. */
  botId: number;
  /** Whether the token is still young enough to use. */
  speaks(): boolean;
}

/** The voice of this step, from what the workflow set; undefined where any part is missing. */
export function voiceFromEnv(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now, limitMs = VOICE_LIMIT_MS): Voice | undefined {
  const token = env[VOICE_TOKEN_ENV] ?? '';
  const botId = Number(env['ZFORGE_GITHUB_APP_BOT_ID'] ?? '');
  const at = Number(env['ZFORGE_VOICE_AT'] ?? '');
  if (token === '' || !Number.isSafeInteger(botId) || botId <= 0 || !Number.isSafeInteger(at) || at <= 0) return undefined;
  return {
    run: (cmd, args) => fullRunner(cmd, args, { GH_TOKEN: token, [VOICE_TOKEN_ENV]: undefined }, undefined, limitMs),
    lookup: (cmd, args) => fullRunner(cmd, args, { [VOICE_TOKEN_ENV]: undefined }, undefined, limitMs),
    botId,
    speaks: () => now() < (at + VOICE_SECONDS) * 1000,
  };
}

/** A body that a gate reads (approvals revoked, the stamp, the merge line, a change accepted as built, a question about numbered files): written by the job token only. */
export const isGateBody = (body: string): boolean => /<!-- zforge:(revoke-approvals -->|road-accepted |stamped |line-|numbers-ask )/.test(body);

/** Last in a body; 2.x put it before the last line. */
const POST_ID = /\n\n<!-- zforge:post [0-9a-f]{32} -->$|<!-- zforge:post [0-9a-f]{32} -->\n\n/g;

export const newPostId = (): string => `<!-- zforge:post ${randomBytes(16).toString('hex')} -->`;

/** A signed body with the post's own id at its end: the start stays as readers know it. */
export const withPostId = (body: string, id: string): string => `${body}\n\n${id}`;

export const withoutPostId = (body: string): string => body.replace(POST_ID, '');

/** GitHub said no: nothing was posted. A 408, a 5xx and no answer at all leave that open. */
export function isRefusal(stdout: string): boolean {
  try {
    const status = String((JSON.parse(stdout) as { status?: unknown } | null)?.status);
    return /^4[0-9]{2}$/.test(status) && status !== '408';
  } catch {
    return false;
  }
}

const REVIEW_EVENTS = ['pull_request_review', 'pull_request_review_comment'];

/** A workflow file that listens to reviews or review comments; one that cannot be understood counts as one. */
export function listensToReviews(text: string): boolean {
  try {
    const on = (parse(text) as { on?: unknown } | null)?.on;
    const events = typeof on === 'string' ? [on] : Array.isArray(on) ? on : typeof on === 'object' && on !== null ? Object.keys(on) : undefined;
    return events === undefined || events.some((e) => typeof e !== 'string' || REVIEW_EVENTS.includes(e));
  } catch {
    return true;
  }
}

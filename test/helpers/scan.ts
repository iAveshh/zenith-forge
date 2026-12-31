// Fake keys, throwaway repositories and a stand-in for the Betterleaks program.
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A GitHub token that does not exist. Its 36 characters are all different, so it never counts as low entropy. */
export function fakeToken(): string {
  const left = [...ALPHABET];
  let body = '';
  while (body.length < 36) body += left.splice(randomInt(left.length), 1)[0];
  return 'gh' + 'p_' + body;
}

export interface Repo {
  dir: string;
  git: (...args: string[]) => string;
  write: (file: string, text: string) => void;
  remove: (file: string) => void;
  /** Stages everything and commits; returns the full id. */
  commit: (message: string) => string;
  head: () => string;
}

export function newRepo(dir: string): Repo {
  mkdirSync(dir, { recursive: true });
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
  const git = (...args: string[]): string => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'user.name', 'test');
  git('config', 'core.autocrlf', 'false');
  const write = (file: string, text: string): void => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), text);
  };
  return {
    dir,
    git,
    write,
    remove: (file) => rmSync(join(dir, file)),
    commit: (message) => {
      git('add', '-A', '-f');
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD');
    },
    head: () => git('rev-parse', 'HEAD'),
  };
}

/** A shell program in the place of Betterleaks. In `body`, "$out" is the report file it was asked for. */
export function standIn(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'betterleaks');
  writeFileSync(path, `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

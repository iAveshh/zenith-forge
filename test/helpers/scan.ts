// Fake keys, throwaway repositories and a stand-in for the Betterleaks program.
import { execFileSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { chmodSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { crc32 } from 'node:zlib';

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
  write: (file: string, text: string | Buffer) => void;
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
  const write = (file: string, text: string | Buffer): void => {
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

/** A zip archive with one file, stored as it is. */
export function zipOf(name: string, text: string): Buffer {
  const data = Buffer.from(text);
  const header = (signature: number, length: number): Buffer => {
    const b = Buffer.alloc(length);
    b.writeUInt32LE(signature, 0);
    return b;
  };
  const sizes = (b: Buffer, at: number): void => {
    b.writeUInt32LE(crc32(data), at);
    b.writeUInt32LE(data.length, at + 4);
    b.writeUInt32LE(data.length, at + 8);
    b.writeUInt16LE(name.length, at + 12);
  };
  const local = header(0x04034b50, 30);
  sizes(local, 14);
  const central = header(0x02014b50, 46);
  sizes(central, 16);
  const entry = Buffer.concat([local, Buffer.from(name), data]);
  const directory = Buffer.concat([central, Buffer.from(name)]);
  const end = header(0x06054b50, 22);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(entry.length, 16);
  return Buffer.concat([entry, directory, end]);
}

/** A shell program in the place of Betterleaks. In `body`, "$out" is the report file it was asked for. */
export function standIn(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'betterleaks');
  writeFileSync(path, `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

// Fake keys, throwaway repositories and stand-ins for the Betterleaks and OSV-Scanner programs.
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { crc32 } from 'node:zlib';
import { testPrograms } from '../../src/scan/tool.js';

const sum = (bytes: string | Buffer): string => createHash('sha256').update(bytes).digest('hex');

/** Only a program with a known sha256 is started: the real program of a test run is made known here. */
const REAL_PROGRAM = process.env['ZFORGE_BETTERLEAKS'] ?? '';
if (existsSync(REAL_PROGRAM)) testPrograms.add(sum(readFileSync(REAL_PROGRAM)));

/** A CLI bundle that also starts the stand-ins of the tests: `lookingStandIn` and the `standIn`s of `bodies`. */
export function testBundle(outfile: string, bodies: string[] = []): void {
  const programs = [sum(LOOKING), sum(LOOKING_OSV), ...bodies.map((b) => sum(standInText(b))), ...testPrograms];
  const script = `import { buildCli } from ${JSON.stringify(pathToFileURL(resolve('scripts/bundle.mjs')).href)}; await buildCli(process.argv[1], { __BETTERLEAKS_TEST_PROGRAMS__: process.argv[2] });`;
  execFileSync(process.execPath, ['--input-type=module', '-e', script, outfile, JSON.stringify(programs)], { stdio: 'pipe' });
}

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** A GitHub token that does not exist. Its 36 characters are all different, so it never counts as low entropy. */
export function fakeToken(): string {
  const left = [...ALPHABET];
  let body = '';
  while (body.length < 36) body += left.splice(randomInt(left.length), 1)[0];
  return 'gh' + 'p_' + body;
}

/** The lines of the body of a private key that does not exist. */
export function fakeKeyBody(): string[] {
  return randomBytes(768).toString('base64').match(/.{1,64}/g)!;
}
/** A file with one private key block; the first line is built so that this file holds none. */
export function keyBlock(body: string[]): string {
  const edge = (word: string): string => `-----${word} RSA PRIVATE ${'KEY'}-----`;
  return `${[edge('BEGIN'), ...body, edge('END')].join('\n')}\n`;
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

const standInText = (body: string): string => `#!/bin/sh\nwhile [ $# -gt 0 ]; do [ "$1" = -o ] && out="$2"; shift; done\n${body}\n`;

/** A shell program in the place of Betterleaks. In `body`, "$out" is the report file it was asked for. */
export function standIn(dir: string, body: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'betterleaks');
  writeFileSync(path, standInText(body));
  testPrograms.add(sum(standInText(body)));
  chmodSync(path, 0o755);
  return path;
}

/**
 * A program in the place of Betterleaks that really looks: every `gh` + `p_` token of the added lines and messages of
 * the listed commits, or of the files of the folder `files`.
 */
export function lookingStandIn(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'betterleaks');
  writeFileSync(path, LOOKING);
  testPrograms.add(sum(LOOKING));
  chmodSync(path, 0o755);
  return path;
}

const LOOKING = `#!/usr/bin/env node
const fs = require('fs'), path = require('path'), cp = require('child_process');
const a = process.argv.slice(2), out = a[a.indexOf('-o') + 1];
const RE = new RegExp('gh' + 'p_[A-Za-z0-9]{36}');
const findings = [];
const add = (file, line, sha) => findings.push({ rule_id: 'github-pat', confidence: 'high', description: 'Uncovered a GitHub token, which', location: { path: file, start_line: line, end_line: line, start_column: 1 },
  attributes: sha === undefined ? {} : { 'git.sha': sha, resource: file === '' ? 'git.commit_message' : 'git.patch' } });
if (a[0] === 'git') {
  const git = (...args) => cp.execFileSync('git', ['--git-dir', a[1], ...args], { encoding: 'utf8', maxBuffer: 64 << 20 });
  for (const c of fs.readFileSync(a[a.indexOf('--commit-list-file') + 1], 'utf8').split('\\n').filter(Boolean)) {
    if (RE.test(git('log', '-1', '--format=%B', c))) add('', 1, c);
    let file = '', line = 0;
    for (const l of git('diff-tree', '-p', '-U0', '--root', '-r', '--no-renames', '--no-commit-id', c).split('\\n')) {
      if (l.startsWith('+++ ')) file = l.slice(6);
      else if (l.startsWith('@@ ')) line = Number(/\\+(\\d+)/.exec(l)[1]);
      else if (l.startsWith('+')) { if (RE.test(l)) add(file, line, c); line++; }
    }
  }
} else {
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
    const p = path.posix.join(d, e.name);
    if (e.isDirectory()) return walk(p);
    fs.readFileSync(p, 'utf8').split('\\n').forEach((l, i) => { if (RE.test(l)) add(p, i + 1); });
  });
  walk(a[1]);
}
fs.writeFileSync(out, JSON.stringify({ scan: { state: 'complete' }, findings }));
`;

/**
 * A shell program in the place of OSV-Scanner. In `body`, "$folder" is the folder it was asked to look at, "$out" the
 * report file and "$given_path" the PATH it was started with.
 */
export function osvStandIn(dir: string, body: string): string {
  const text = `#!/bin/sh\ngiven_path="$PATH"; PATH=/usr/bin:/bin\nfor a in "$@"; do [ "$prev" = --output-file ] && out="$a"; prev="$a"; folder="$a"; done\n${body}\n`;
  return writeProgram(dir, 'osv-scanner', text);
}

/**
 * A program in the place of OSV-Scanner that reads the folder. A lock file holds JSON: a list of
 * `[name, version, ...[problem, severity, repaired version]]`; other text holds no package, and a file that starts with
 * BROKEN cannot be read. `package.json`, `*.in` and `*.list` files are no lock files. In a requirements file as zforge
 * writes it, each `name==version` line is a package, and `django==3.2` has a serious problem. Of a .NET project file and
 * a `pom.xml` the packages written in one line are read, one of version 6.6.6 with a serious problem.
 *
 * A pipeline test steers it with a folder `osv-control` two levels above the program's own temporary folder: each start
 * is noted in its file `runs`, and while it holds `no-list` the lists cannot be loaded.
 */
export const lookingOsv = (dir: string): string => writeProgram(dir, 'osv-scanner', LOOKING_OSV);

function writeProgram(dir: string, name: string, text: string): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, name);
  writeFileSync(path, text);
  testPrograms.add(sum(text));
  chmodSync(path, 0o755);
  return path;
}

// The program gets a PATH with nothing on it.
const LOOKING_OSV = `#!${process.execPath}
const fs = require('fs'), path = require('path');
const a = process.argv.slice(2), out = a[a.indexOf('--output-file') + 1], folder = a[a.length - 1];
const control = path.resolve('..', '..', 'osv-control');
if (fs.existsSync(control)) {
  fs.appendFileSync(path.join(control, 'runs'), 'run\\n');
  if (fs.existsSync(path.join(control, 'no-list'))) { console.error('could not load db for RubyGems ecosystem: no network'); process.exit(127); }
}
const results = [];
let read = 0, found = 0;
const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).forEach((e) => {
  const p = path.join(d, e.name);
  if (e.isDirectory()) return walk(p);
  if (e.name === 'package.json' || /[.](in|list)$/.test(e.name)) return;
  const text = fs.readFileSync(p, 'utf8');
  if (text.startsWith('BROKEN')) return console.error('Error running ruby/gemfilelock extractor: ' + p.slice(1) + ': could not extract: bad');
  const pinned = (l) => l.split('==').concat(l === 'django==3.2' ? [['GHSA-django', '9.8', '4.0']] : []);
  // A .NET project file: its PackageReference elements. A pom.xml: its dependencies, without those with a property.
  const project = /[.](cs|fs)proj$/.test(e.name);
  const xml = project ? [...text.matchAll(/<PackageReference Include="([^"]*)"(?: Version="([^"]*)")?/g)].map((m) => [m[1], m[2] || ''])
    : e.name === 'pom.xml' ? [...text.matchAll(/<dependency><groupId>([^<]*)<[/]groupId><artifactId>([^<]*)<[/]artifactId>(?:<version>([^<]*)<[/]version>)?/g)]
      .filter((m) => !(m[3] || '').includes('$')).map((m) => [m[1] + ':' + m[2], m[3] || '']) : undefined;
  // "<!--report group:artifact 1.0-->" in a pom.xml: a version the program finds elsewhere, as in a parent.
  if (e.name === 'pom.xml') for (const m of text.matchAll(/<!--report (\\S+) (\\S+)-->/g)) xml.push([m[1], m[2]]);
  // A Gradle lock file: "group:artifact:version=configurations" lines.
  const gradle = e.name === 'gradle.lockfile' && !text.startsWith('[') && text !== 'BROKEN'
    ? text.split('\\n').filter((l) => l.includes(':')).map((l) => { const [g, a, v] = l.split('=')[0].split(':'); return [g + ':' + a, v]; }) : undefined;
  const ecosystem = project || e.name === 'packages.lock.json' ? 'NuGet' : e.name === 'pom.xml' || gradle ? 'Maven' : 'RubyGems';
  const serious = ([name, version]) => [name, version].concat(version === '6.6.6' ? [['GHSA-' + name, '9.8', '7.0.0']] : []);
  const list = xml || gradle ? (xml || gradle).map(serious) : /^zforge-requirements-/.test(e.name) ? text.split('\\n').filter((l) => l.includes('==')).map(pinned)
    : text.startsWith('[') ? JSON.parse(text) : [];
  read++;
  console.error('Scanned ' + p + ' file and found ' + list.length + ' packages');
  const packages = list.map(([name, version, ...problems]) => {
    found += problems.length;
    // The version LOCAL stands for the project's own package, which the program lists without one.
    return {
      package: version === 'LOCAL' ? { name, version: '', ecosystem, purl: 'pkg:npm/' + name + '?source=LOCAL' } : { name, version, ecosystem },
      groups: problems.map(([id, severity]) => ({ ids: [id], aliases: ['CVE-of-' + id], max_severity: severity })),
      vulnerabilities: problems.map(([id, , fixed]) => ({ id, summary: 'Summary of ' + id,
        affected: [{ package: { name, ecosystem }, ranges: [{ type: 'ECOSYSTEM', events: fixed ? [{ introduced: '0' }, { fixed }] : [] }] }] })),
    };
  });
  results.push({ source: { path: p, type: 'lockfile' }, packages });
});
walk(folder);
if (read === 0) process.exit(128);
fs.writeFileSync(out, JSON.stringify({ results }));
process.exit(found === 0 ? 0 : 1);
`;

/** A lock file of `lookingOsv`: one package with a serious problem, and the version that repairs it when there is one. */
export const badLock = (fixed?: string): string => JSON.stringify([['rack', '1.0', ['GHSA-x', '9.8', ...(fixed === undefined ? [] : [fixed])]]]);

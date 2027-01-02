// The documents of `zforge setup`: every flag is listed, and every link that setup prints or a first reader follows
// leads somewhere.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { installLine } from '../src/member/check.js';
import { SETUP_USAGE } from '../src/member/setup.js';

const read = (path: string): string => readFileSync(path, 'utf8');
/** As GitHub makes the anchor of a heading: a link counts as its text, and a repeat of a heading gets -1, -2. */
const anchor = (heading: string): string => heading.trim().replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').toLowerCase().replace(/[^\p{L}\p{M}\p{N} _-]/gu, '').replaceAll(' ', '-');
const prose = (path: string): string => read(path).replace(/^ *```[\s\S]*?^ *```/gm, '');
const anchors = (path: string): string[] => {
  const seen = new Map<string, number>();
  return [...prose(path).matchAll(/^#{1,6} +(.*)$/gm)].map((m) => {
    const id = anchor(m[1]!);
    const n = seen.get(id) ?? 0;
    seen.set(id, n + 1);
    return n === 0 ? id : `${id}-${n}`;
  });
};

function follows(path: string, id: string | undefined, from = path): void {
  expect(existsSync(path), `${from}: ${path}`).toBe(true);
  if (id !== undefined) expect(anchors(path), `${from}: ${path}#${id}`).toContain(id);
}

/** Every address a page links to: [a](x), [r]: x, and src, srcset and href in HTML. Code in a line is left out. */
function targets(text: string): string[] {
  const t = text.replace(/`[^`\n]*`/g, '``');
  const all = (re: RegExp): string[] => [...t.matchAll(re)].map((m) => m[1]!);
  return [
    ...all(/\]\(([^)\s]+)\)/g),
    ...all(/^ {0,3}\[(?!\^)[^\]]+\]:[ \t]+<?([^\s>]+)/gm),
    ...all(/\b(?:src|href)="([^"]*)"/g),
    ...all(/\bsrcset="([^"]*)"/g).flatMap((set) => set.split(',').map((one) => one.trim().split(/\s+/)[0]!)),
  ];
}

/** Follows each link of a page that stays in the repository. */
function page(path: string, text: string): void {
  for (const link of targets(text)) {
    if (/^[a-z]+:/.test(link)) continue;
    const [file, id] = link.split('#') as [string, string | undefined];
    follows(file === '' ? path : join(dirname(path), file), id, path);
  }
}

/**
 * What a message or a written file of zforge names: `docs/<page>.md`, or the web address `${DOCS}/<page>.md`, each with
 * its anchor or with a heading in quotes after it. A `docs/guides/` or `${DOCS}/` path without `.md` is an error. Lines
 * that are only a code comment are left out. Returns how many.
 */
function named(source: string, text: string): number {
  const code = text.replace(/^\s*(\/\/|\/\*|\*).*$/gm, '');
  for (const [whole, file] of code.matchAll(/(?:\$\{DOCS\}\/|(?<![\w./-])docs\/guides\/)([\w./-]*)/g)) {
    expect(file!.replace(/\.+$/, ''), `${source}: ${whole}`).toMatch(/\.md$/);
  }
  let found = 0;
  for (const [, file, id, heading] of code.matchAll(/(?:\$\{DOCS\}\/|(?<![\w./-])docs\/)([\w./-]+?\.md)(?:#([\w-]+))?(?:, "([^"]+)")?/g)) {
    const path = join('docs', file!);
    found++;
    follows(path, id, source);
    if (heading !== undefined) follows(path, anchor(heading), source);
  }
  return found;
}

const markdownIn = (dir: string): string[] => readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => join(dir, f));
const PAGES = ['README.md', ...markdownIn('docs'), ...markdownIn('docs/guides')];
const SOURCES = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.ts')).map((f) => join('src', f));

/** The release the install lines of the documents name. */
const PUBLISHED = '2.4.0';
/** The line `check` and `update` print, as the two lines of a code block. */
const installOf = (version: string): [string, string] => installLine(version).split(' ; ') as [string, string];

describe('zforge setup: the documents', () => {
  it('docs/cli.md lists every flag of setup', () => {
    const section = /^## `zforge setup`[^\n]*\n([\s\S]*?)^## /m.exec(read('docs/cli.md'))?.[1] ?? '';
    const flags = SETUP_USAGE.match(/--[a-z-]+/g)!;
    expect(flags.length).toBeGreaterThan(15);
    for (const flag of flags) expect(section, flag).toMatch(new RegExp(`${flag}(?![a-z-])`));
  });

  it('"point 5" of what you need is the one about the project\'s own CI', () => {
    const prerequisites = /^## What you need\n([\s\S]*?)^## /m.exec(read('docs/guides/set-up-by-hand.md'))![1]!;
    expect(prerequisites).toMatch(/^5\. \*\*Your own CI/m);
  });

  it.each(PAGES)('every link of %s into the repository leads somewhere', (path) => page(path, prose(path)));

  it.each([
    ['a link', '[a](no-such.md)'],
    ['a reference link', '[r]: no-such.md'],
    ['the src of a picture', '<img src="docs/no-such.svg" alt="">'],
    ['the srcset of a picture', '<picture><source srcset="docs/images/architecture-light.svg 1x, docs/no-such.svg 2x"></picture>'],
    ['an href', '<a href="no-such.md">a</a>'],
  ])('a broken page address is seen: %s', (_, text) => {
    expect(() => page('README.md', text)).toThrow(/no-such/);
  });

  it('every page and heading that a string in the source names is there', () => {
    let found = 0;
    for (const source of SOURCES) found += named(source, read(source));
    expect(found).toBeGreaterThan(10);
  });

  it.each([
    "'see docs/guides/deploy, \"Approve a deploy\"'",
    '`see ${DOCS}/guides/no-such`',
    '`(${DOCS}/guides/deploy#approve-a-deploy).`',
  ])('a page named without .md in the source is seen: %s', (code) => {
    expect(() => named('src/x.ts', code)).toThrow(/\.md/);
  });

  it('the first page of the README takes a newcomer from nothing to the first ticket', () => {
    const first = read('README.md').split(/^## Status$/m)[0]!;
    for (const part of ['Node 22', 'gh auth login', 'API key', 'subscription', 'zforge setup', 'merge', 'dist/zforge-member.mjs', 'zforge check', 'zforge settings', 'zforge update']) {
      expect(first, part).toContain(part);
    }
  });

  it('newcomer 3, 12 and 13: the way that works today comes first and whole, and the words are explained', () => {
    const first = read('README.md').split(/^## Status$/m)[0]!;
    const at = (part: string): number => first.indexOf(part);
    // Two commands install a release that exists: change this version when a new one is published, not before.
    const [download, install] = installOf(PUBLISHED);
    const at2 = first.indexOf(`\n${download}\n${install}\n`);
    expect(at2).toBeGreaterThan(-1);
    expect(at2).toBeLessThan(at('npm run bundle'));
    expect(at2).toBeLessThan(at('\nzforge setup\n'));
    expect(first).not.toContain('asks once');
    expect(first).toContain('the spec (what will be built), the plan (how)');
  });

  it.each(['README.md', 'docs/get-started.md', 'docs/guides/set-up-by-hand.md'])('%s installs the published release with gh and then npm, which also works for a private repository', (page) => {
    const text = read(page);
    const [download, install] = installOf(PUBLISHED);
    expect(text.replace(/^ +/gm, '')).toContain(`\n${download}\n${install}\n`);
    expect(text).not.toMatch(/npm install -g https:/);
    for (const v of text.match(/zenith-forge-\d+\.\d+\.\d+\.tgz/g)!) expect(v).toBe(`zenith-forge-${PUBLISHED}.tgz`);
  });

  it('the checked way takes the signed file when the release has one', () => {
    const text = read('docs/guides/set-up-by-hand.md');
    expect(text).toContain(`--pattern "zenith-forge-${PUBLISHED}.tgz*"`);
    expect(text).toContain(`--bundle zenith-forge-<version>.tgz.sigstore.json`);
    expect(text).toContain('2.4.0 and older');
  });

  it('says once in Get started that gh must be signed in with access to the repository', () => {
    expect(read('docs/get-started.md').match(/can read `iAveshh\/zenith-forge`/g)).toHaveLength(1);
  });
});

import { spawnSync } from 'node:child_process';
import { generateKeyPairSync, verify } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse, stringify } from 'yaml';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fullRunner, type FullRunner } from '../src/cli/runner.js';
import { installZforge } from '../src/install/install.js';
import { appJwt, appOf, installedOn } from '../src/member/app-api.js';
import { IDENTITY_USAGE, type IdentityDeps } from '../src/member/identity.js';
import { memberMain } from '../src/member/main.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
const PEM = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
/** A line of the key's body: nothing but the key holds it. */
const PART = PEM.split('\n')[3]!;
const CLIENT_ID = 'Iv23liAbCdEf';

let root: string;
let cli: string;
let registry: string;
let template: string;
const before = { ...process.env };

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'member-identity-')));
  cli = join(root, 'zforge.mjs');
  writeFileSync(cli, '// zforge of this test\n');
  registry = freshRegistry(root);
  template = join(root, 'template');
  mkdirSync(template);
  writeFileSync(join(template, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
  installZforge({ target: template, harness: 'claude-code', client: 'acme', owner: '@octo', cliPath: cli, registryPath: registry, defaultBranch: 'main' });
});
afterAll(() => rmSync(root, { recursive: true, force: true }), 60_000);
afterEach(() => {
  for (const k of Object.keys(process.env)) if (!(k in before)) delete process.env[k];
  Object.assign(process.env, before);
  vi.restoreAllMocks();
});

function git(cwd: string, ...args: string[]): string {
  const r = spawnSync('git', ['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', ...args], { cwd, encoding: 'utf8', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.replace(/\n$/, '');
}

interface Options {
  /** null: no network block. */
  network?: string | null;
  app?: Record<string, unknown>;
  admin?: boolean;
  owner?: 'User' | 'Organization';
  /** The slug GitHub gives. */
  slug?: string;
  /** How many looks find no installation. */
  notInstalled?: number;
  secretFails?: boolean;
  /** GitHub does not take the key. */
  badKey?: boolean;
  botMissing?: boolean;
  /** The account GitHub says the App is of. */
  appOwner?: string;
  /** The repository's secrets; null: they cannot be listed. */
  secrets?: string[] | null;
  /** api.github.com does not answer Node. */
  unreachable?: boolean;
  manifest?: (m: { zforgeVersion: string; cliSha256: string }) => void;
  /** The permissions the login lists (`gh api -i user`); not set: GitHub lists none. */
  scopes?: string;
}

function scene(o: Options = {}) {
  const dir = mkdtempSync(join(root, 's-'));
  const work = join(dir, 'work');
  const temp = join(dir, 'tmp');
  const origin = join(dir, 'github', 'o', 'r.git');
  for (const d of [temp, origin]) mkdirSync(d, { recursive: true });
  cpSync(template, work, { recursive: true });
  const config = parse(readFileSync(join(work, 'zforge.yaml'), 'utf8')) as Record<string, unknown>;
  if (o.network === null) delete config['network'];
  else config['network'] = { mode: o.network ?? 'report' };
  if (o.app !== undefined) config['github'] = { app: o.app };
  writeFileSync(join(work, 'zforge.yaml'), stringify(config));
  if (o.manifest !== undefined) {
    const file = join(work, '.zforge/MANIFEST.json');
    const m = JSON.parse(readFileSync(file, 'utf8')) as { zforgeVersion: string; cliSha256: string };
    o.manifest(m);
    writeFileSync(file, JSON.stringify(m));
  }
  git(origin, 'init', '-q', '--bare', '-b', 'main');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'add', '-A', '-f');
  git(work, 'commit', '-qm', 'init');
  git(work, 'push', '-q', origin, 'main:refs/heads/main');
  git(work, 'remote', 'add', 'origin', 'https://github.com/o/r.git');
  git(work, 'config', 'user.name', 'Mem Ber');
  git(work, 'config', 'user.email', 'member@example.com');
  writeFileSync(join(dir, 'gitconfig'), '');
  Object.assign(process.env, { TMPDIR: temp, GIT_CONFIG_GLOBAL: join(dir, 'gitconfig'), GIT_CONFIG_SYSTEM: '/dev/null' });

  const slug = o.slug ?? 'zforge-o';
  /** What happened, in order. */
  const log: string[] = [];
  const calls: { cmd: string; args: string[]; input: string | undefined }[] = [];
  const pulls: string[][] = [];
  const reply = (body: unknown, exitCode = 0) => ({ stdout: JSON.stringify(body), stderr: '', exitCode });
  const gitOrigin = (...a: string[]): Buffer => spawnSync('git', ['--git-dir', origin, ...a], { maxBuffer: 1 << 28 }).stdout;
  const settingsRun: FullRunner = async (cmd, args, env, input) => {
    calls.push({ cmd, args, input });
    if (cmd !== 'gh') return fullRunner(cmd, args, env, input);
    log.push(`gh ${args.join(' ').split('\n')[0]}`);
    if (args[0] === 'secret') {
      // gh may quote what it read.
      return o.secretFails === true ? { stdout: input!, stderr: `HTTP 403 ${input!}`, exitCode: 1 } : reply('');
    }
    if (args.includes('-f')) {
      pulls.push(args);
      return reply({ number: 12, html_url: 'https://github.com/o/r/pull/12' });
    }
    if (args[1] === '-i' && o.scopes !== undefined) return { stdout: `HTTP/2.0 200 OK\r\nX-Oauth-Scopes: ${o.scopes}\r\n\r\n{}`, stderr: '', exitCode: 0 };
    if (args[1] === `users/${slug}[bot]`) return o.botMissing === true ? reply({ message: 'Not Found', status: '404' }, 1) : reply({ id: 4242, type: 'Bot' });
    const rest = args[1]!.replace(/^repos\/o\/r\/?/, '');
    if (rest.startsWith('actions/secrets')) {
      if (o.secrets === null) return reply({ message: 'Forbidden', status: '403' }, 1);
      const names = o.secrets ?? ['ANTHROPIC_API_KEY'];
      return reply([{ total_count: names.length, secrets: names.map((name) => ({ name })) }]);
    }
    if (rest === '') return reply({ default_branch: 'main', permissions: { admin: o.admin ?? true, push: true }, owner: { type: o.owner ?? 'User' } });
    if (rest === 'branches/main') return reply({ commit: { sha: gitOrigin('rev-parse', 'refs/heads/main').toString().trim() } });
    if (rest.startsWith('pulls?')) return reply([]);
    const tree = /^git\/trees\/([0-9a-f]+)$/.exec(rest);
    if (tree !== null) return reply({ tree: gitOrigin('ls-tree', tree[1]!).toString().split('\n').filter(Boolean).map((l) => { const [head, name] = l.split('\t'); const [mode, type, sha] = head!.split(' '); return { path: name, mode, type, sha }; }) });
    const blob = /^git\/blobs\/([0-9a-f]+)$/.exec(rest);
    if (blob !== null) return reply({ encoding: 'base64', content: gitOrigin('cat-file', 'blob', blob[1]!).toString('base64') });
    return reply({ message: 'Not Found', status: '404' }, 1);
  };

  let looks = 0;
  const api = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace('https://api.github.com', '');
    log.push(`${init?.method ?? 'GET'} ${path}`);
    const json = (body: unknown, status = 200): Response => new Response(JSON.stringify(body), { status });
    if (path === '/') {
      if (o.unreachable === true) throw new TypeError('fetch failed');
      return json({});
    }
    const owner = { login: o.appOwner ?? 'O' };
    if (path.startsWith('/app-manifests/')) return json({ slug, client_id: CLIENT_ID, pem: PEM, owner, html_url: `https://github.com/apps/${slug}` }, 201);
    const auth = (init?.headers as Record<string, string>)['authorization']!;
    const [head, body, signature] = auth.replace('Bearer ', '').split('.') as [string, string, string];
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), rsa.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
    if (o.badKey === true) return json({ message: 'A JSON web token could not be decoded' }, 401);
    if (path === '/app') return json({ slug, owner, html_url: `https://github.com/apps/${slug}` });
    if (path === '/repos/o/r/installation') return looks++ < (o.notInstalled ?? 1) ? json({ message: 'Not Found' }, 404) : json({ id: 1 });
    return json({}, 404);
  }) as typeof fetch;

  let time = Date.parse('2026-12-24T00:00:00Z');
  let stop: () => void = () => {};
  const pages: string[] = [];
  const deps: IdentityDeps & { settingsRun: FullRunner } = {
    settingsRun,
    host: pathToFileURL(join(dir, 'github')).href,
    cli,
    registry,
    fetch: api,
    open: (url) => {
      log.push(`open ${url.startsWith('http://127.0.0.1') ? 'the local page' : url}`);
      if (!url.startsWith('http://127.0.0.1')) return;
      // The person: presses the button, and "Create" on GitHub.
      pages.push(url);
      void (async () => {
        const state = /state=([0-9a-f]+)/.exec(await (await fetch(url)).text())![1]!;
        await fetch(`${new URL(url).origin}/created?code=thecode&state=${state}`);
      })();
    },
    sleep: async (ms) => { time += ms; },
    now: () => time,
    interrupt: (s) => { stop = s; return () => {}; },
  };
  return {
    dir, work, origin, deps, log, calls, pulls, pages, slug,
    stop: () => stop(),
    elapsed: () => time - Date.parse('2026-12-24T00:00:00Z'),
    keyFile: (text: string): string => {
      const file = join(dir, 'app.pem');
      writeFileSync(file, text);
      return file;
    },
    /** The zforge.yaml of the pull request's branch. */
    proposed: (): Record<string, any> => {
      const branch = git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n').find((b) => b !== 'main')!;
      return parse(git(origin, 'show', `${branch}:zforge.yaml`)) as Record<string, any>;
    },
    branches: () => git(origin, 'for-each-ref', '--format=%(refname:short)', 'refs/heads').split('\n'),
  };
}
type Scene = ReturnType<typeof scene>;

async function identity(s: Scene, args: string[] = []): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((x) => ((err += String(x)), true));
  const code = await memberMain(['identity', ...args], { cwd: s.work, ...s.deps });
  o.mockRestore();
  e.mockRestore();
  return { code, out, err };
}

/** The key went to one call, on standard input, and shows up nowhere else. */
function keyOnlyOnInput(s: Scene, r: { out: string; err: string }, stored = 1): void {
  expect(s.calls.filter((c) => c.input !== undefined).map((c) => [c.cmd, ...c.args, c.input])).toEqual(Array(stored).fill(['gh', 'secret', 'set', 'ZFORGE_GITHUB_APP_KEY', '--repo', 'o/r', PEM]));
  for (const c of s.calls) expect(c.args.join(' ')).not.toContain(PART);
  expect(`${r.out}${r.err}`).not.toContain(PART);
}

const nothingMade = (s: Scene): void => {
  expect(s.log.filter((l) => !l.startsWith('gh api repos/'))).toEqual([]);
  expect(s.branches()).toEqual(['main']);
};

const APP = { slug: 'zforge-o', clientId: CLIENT_ID, botId: 4242 };

describe('zforge identity', () => {
  it('registers, stores the key, waits for the installation, reads the bot and opens a pull request', async () => {
    const s = scene({ slug: 'zforge-o-1', notInstalled: 2 });
    const r = await identity(s);
    expect(r, r.err).toMatchObject({ code: 0, err: '' });
    const steps = s.log.filter((l) => !/^gh api repos\/o\/r($|\/(git|branches|pulls\?|actions))/.test(l));
    expect(steps).toEqual([
      'gh api -i user',
      'GET /',
      'open the local page',
      'POST /app-manifests/thecode/conversions',
      'gh secret set ZFORGE_GITHUB_APP_KEY --repo o/r',
      'open https://github.com/apps/zforge-o-1/installations/new',
      'GET /repos/o/r/installation',
      'GET /repos/o/r/installation',
      'GET /repos/o/r/installation',
      'gh api users/zforge-o-1[bot]',
      // The settings command reads them again: it renders the workflow.
      'gh api -i user',
      expect.stringMatching(/^gh api repos\/o\/r\/pulls -f title=zforge: set github\.app\.enabled and 3 more/),
    ]);
    expect(s.elapsed()).toBe(10_000);
    // The slug is GitHub's, not the name that was asked for.
    expect(s.proposed()['github']).toEqual({ app: { enabled: true, slug: 'zforge-o-1', clientId: CLIENT_ID, botId: 4242 } });
    expect(r.out).toContain('https://github.com/apps/zforge-o-1/installations/new');
    expect(r.out).toContain('https://github.com/settings/apps/zforge-o-1');
    expect(r.out).toContain('https://raw.githubusercontent.com/iAveshh/zenith-forge/aa61f6b5992bb7e13f5fe050567738d87adcada2/docs/images/zforge-logo.png');
    expect(r.out.indexOf('zforge-logo.png')).toBeGreaterThan(r.out.indexOf('pull/12'));
    keyOnlyOnInput(s, r);
    expect(process.env['GH_HOST']).toBe('github.com');
  });

  it('an organisation: its own pages', async () => {
    const s = scene({ owner: 'Organization' });
    const r = await identity(s, ['--name', 'zforge']);
    expect(r.code, r.err).toBe(0);
    expect(r.out).toContain('https://github.com/organizations/o/settings/apps/zforge-o');
  });

  it('when the key cannot be stored it says how to go on, shows no part of it and opens no pull request', async () => {
    const s = scene({ secretFails: true });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('could not store');
    expect(r.err).toContain(`zforge identity --key-file <file.pem> --client-id ${CLIENT_ID}`);
    expect(r.err).toContain('https://github.com/settings/apps/zforge-o');
    expect(s.branches()).toEqual(['main']);
    keyOnlyOnInput(s, r);
  });

  it.each(['off', null])('with the network limit %s nothing is made, and it says how to switch it on', async (network) => {
    const s = scene({ network });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('zforge settings set network.mode report');
    nothingMade(s);
  });

  it('without the admin right nothing is made', async () => {
    const s = scene({ admin: false });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('admin');
    nothingMade(s);
  });

  it('with an App there already nothing is made', async () => {
    const s = scene({ app: APP });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('zforge-o');
    expect(r.err).toContain('--key-file');
    nothingMade(s);
  });

  it.each([[[]], [['--key-file']]])('a login without the workflow permission: nothing is made %s', async (how) => {
    // The pull request carries the new workflow, which such a login cannot push: found before anything is made.
    const s = scene({ scopes: 'repo, read:org' });
    const r = await identity(s, how.length === 0 ? [] : ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('workflow');
    expect(s.log.filter((l) => !l.startsWith('gh api'))).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('a project with an older zforge is updated first: nothing is made', async () => {
    const s = scene({ manifest: (m) => Object.assign(m, { zforgeVersion: '2.0.0', cliSha256: '0'.repeat(64) }) });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('zforge update');
    nothingMade(s);
  });

  it('--key-file: no registration, the slug comes from GitHub, also with an App there', async () => {
    const s = scene({ app: { ...APP, slug: 'old-name' } });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r, r.err).toMatchObject({ code: 0 });
    expect(s.pages).toEqual([]);
    expect(s.log).toContain('GET /app');
    expect(s.log.indexOf('GET /app')).toBeLessThan(s.log.indexOf('gh secret set ZFORGE_GITHUB_APP_KEY --repo o/r'));
    expect(s.proposed()['github']).toEqual({ app: { enabled: true, ...APP } });
    keyOnlyOnInput(s, r);
  });

  it('--key-file with a key GitHub does not take: nothing is stored', async () => {
    const s = scene({ badKey: true });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('401');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  const ec = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
  it.each([['no key at all', 'hello'], ['another kind of key', ec], ['a public key', rsa.publicKey.export({ type: 'pkcs1', format: 'pem' }) as string]])('--key-file with %s is refused before any call', async (_name, text) => {
    const s = scene();
    const r = await identity(s, ['--key-file', s.keyFile(text), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('RSA private key');
    expect(s.calls).toEqual([]);
    expect(s.log).toEqual([]);
  });

  it('--key-file that is not there is refused before any call', async () => {
    const s = scene();
    const r = await identity(s, ['--key-file', 'none.pem', '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(s.calls).toEqual([]);
  });

  it.each([
    [['--key-file', 'a.pem']], [['--client-id', CLIENT_ID]], [['--key-file', 'a.pem', '--client-id', 'a b']], [['--name', 'x', '--key-file', 'a.pem', '--client-id', CLIENT_ID]],
    [['--name', 'x'.repeat(35)]], [['--name', '']], [['--repo', 'nope']], [['--bogus']], [['extra']],
  ])('wrong use: %j', async (args) => {
    const s = scene();
    const r = await identity(s, args);
    expect(r).toMatchObject({ code: 2, err: `${IDENTITY_USAGE}\n` });
    expect(s.calls).toEqual([]);
  });

  it('no installation after 15 minutes: exit 1, the key is stored, how to go on, and no pull request', async () => {
    const s = scene({ notInstalled: Infinity });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('not installed on o/r');
    expect(r.err).toContain('The key is stored');
    expect(r.err).toContain(`zforge identity --key-file <file.pem> --client-id ${CLIENT_ID}`);
    expect(s.elapsed()).toBe(15 * 60_000);
    expect(s.branches()).toEqual(['main']);
    expect(s.pulls).toEqual([]);
  });

  it('when the bot user cannot be read: how to go on, and no pull request', async () => {
    const s = scene({ botMissing: true });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('zforge-o[bot]');
    expect(r.err).toContain('--key-file');
    expect(s.branches()).toEqual(['main']);
  });

  it('Ctrl+C on the page: exit 130 and nothing was changed', async () => {
    const s = scene();
    s.deps.open = () => s.stop();
    const r = await identity(s);
    expect(r.code).toBe(130);
    expect(r.err).toContain('nothing was changed');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('Ctrl+C while it waits for the installation: exit 130, and it says that the key is stored', async () => {
    const s = scene({ notInstalled: Infinity });
    s.deps.sleep = async () => s.stop();
    const r = await identity(s);
    expect(r.code).toBe(130);
    expect(r.err).not.toContain('nothing was changed');
    expect(r.err).toContain('The key is stored');
    expect(s.branches()).toEqual(['main']);
  });

  it('Ctrl+C after GitHub made the App: it says so and where to delete it', async () => {
    const s = scene();
    const given = s.deps.fetch!;
    s.deps.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      if (!String(url).includes('/app-manifests/')) return given(url, init);
      s.stop();
      throw new Error('aborted');
    }) as typeof fetch;
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('made the App');
    expect(r.err).toContain('https://github.com/settings/apps');
    expect(r.err).not.toContain('nothing was changed');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
  });

  it.each([[[] as string[]], [['--key-file']]])('when api.github.com does not answer, nothing is made (%j)', async (how) => {
    const s = scene({ unreachable: true });
    const r = await identity(s, how.length === 0 ? [] : ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('only through gh');
    expect(r.err).toContain('proxy');
    expect(r.err).toContain('direct access');
    // The login's permissions were read first: a read.
    expect(s.log.filter((l) => !l.startsWith('gh api repos/'))).toEqual(['gh api -i user', 'GET /']);
    expect(s.branches()).toEqual(['main']);
  });

  it('a new App of another account: its key is not stored, and it says which to delete', async () => {
    const s = scene({ appOwner: 'mallory' });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('the App zforge-o is of the account mallory');
    expect(r.err).toContain('the repository o/r is of o');
    expect(r.err).toContain('Delete it (https://github.com/settings/apps');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('--key-file with the App of another account: nothing is stored', async () => {
    const s = scene({ appOwner: 'mallory' });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('the App zforge-o is of the account mallory');
    expect(r.err).toContain('the repository o/r is of o');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('with the secret there already no second App is made', async () => {
    const s = scene({ secrets: ['ZFORGE_GITHUB_APP_KEY'] });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('--key-file');
    expect(r.err).toContain('gh secret delete ZFORGE_GITHUB_APP_KEY --repo o/r');
    nothingMade(s);
  });

  it('when the secrets cannot be listed no App is made', async () => {
    const s = scene({ secrets: null });
    const r = await identity(s);
    expect(r.code).toBe(1);
    expect(r.err).toContain('secrets');
    nothingMade(s);
  });

  it('--key-file goes on with the secret there', async () => {
    const s = scene({ secrets: ['ZFORGE_GITHUB_APP_KEY'] });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code, r.err).toBe(0);
    keyOnlyOnInput(s, r);
  });

  it('when the settings cannot be changed, the command to run carries --repo as it was given', async () => {
    const s = scene();
    s.deps.host = pathToFileURL(join(s.dir, 'nowhere')).href;
    const r = await identity(s, ['--repo', 'o/r']);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/zforge settings set github\.app\.enabled true .*github\.app\.botId 4242 --repo o\/r/);
  });

  it.each(['true', 'false'])('--key-file keeps enabled: %s', async (enabled) => {
    const s = scene({ app: { ...APP, slug: 'old-name', enabled: enabled === 'true' } });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code, r.err).toBe(0);
    expect(s.proposed()['github']['app']).toMatchObject({ slug: 'zforge-o', enabled: enabled === 'true' });
  });

  it('--key-file for another App that is not installed: the key is not stored', async () => {
    const s = scene({ app: { ...APP, clientId: 'Iv23liOTHER' }, notInstalled: Infinity });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code).toBe(1);
    expect(r.err).toContain('https://github.com/apps/zforge-o/installations/new');
    expect(r.err).toContain('nothing was changed');
    expect(s.calls.filter((c) => c.args[0] === 'secret')).toEqual([]);
    expect(s.branches()).toEqual(['main']);
  });

  it('--key-file for another App that is installed: looked at first, then stored', async () => {
    const s = scene({ app: { ...APP, clientId: 'Iv23liOTHER' }, notInstalled: 0 });
    const r = await identity(s, ['--key-file', s.keyFile(PEM), '--client-id', CLIENT_ID]);
    expect(r.code, r.err).toBe(0);
    expect(s.log.indexOf('GET /repos/o/r/installation')).toBeLessThan(s.log.indexOf('gh secret set ZFORGE_GITHUB_APP_KEY --repo o/r'));
    keyOnlyOnInput(s, r);
  });

  it('zforge --help lists the command', async () => {
    let out = '';
    vi.spyOn(process.stdout, 'write').mockImplementation((x) => ((out += String(x)), true));
    await memberMain(['--help']);
    expect(out).toMatch(/\n {2}identity +\S/);
  });
});

describe('the calls with the App\'s key', () => {
  it('a token of nine minutes, a minute back, for the client id', () => {
    const now = new Date('2026-12-24T12:00:00Z');
    const [head, body, signature] = appJwt(CLIENT_ID, PEM, now).split('.') as [string, string, string];
    const read = (p: string): unknown => JSON.parse(Buffer.from(p, 'base64url').toString());
    const t = now.getTime() / 1000;
    expect(read(head)).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(read(body)).toEqual({ iat: t - 60, exp: t + 540, iss: CLIENT_ID });
    expect(verify('RSA-SHA256', Buffer.from(`${head}.${body}`), rsa.publicKey, Buffer.from(signature, 'base64url'))).toBe(true);
  });

  const answers = (status: number, body: unknown): typeof fetch => (async () => new Response(JSON.stringify(body), { status })) as typeof fetch;

  it('installed, not installed, and any other answer is an error without its body', async () => {
    await expect(installedOn('o/r', CLIENT_ID, PEM, answers(200, { id: 1 }))).resolves.toBe(true);
    await expect(installedOn('o/r', CLIENT_ID, PEM, answers(404, {}))).resolves.toBe(false);
    await expect(installedOn('o/r', CLIENT_ID, PEM, answers(500, { message: 'BODY' }))).rejects.toThrow(/^GitHub answered 500$/);
    await expect(appOf(CLIENT_ID, PEM, answers(401, { message: 'BODY' }))).rejects.toThrow(/^GitHub answered 401$/);
    await expect(appOf(CLIENT_ID, PEM, answers(200, { slug: 'a', html_url: 'https://github.com/apps/a', owner: { login: 'o' } }))).resolves.toEqual({ slug: 'a', htmlUrl: 'https://github.com/apps/a', owner: 'o' });
  });
});

describe('fullRunner with input', () => {
  it('gives it on standard input, and a program that does not read it does no harm', async () => {
    const echo = ['-e', 'process.stdin.pipe(process.stdout)'];
    await expect(fullRunner(process.execPath, echo, undefined, 'line one\nline two\n')).resolves.toMatchObject({ exitCode: 0, stdout: 'line one\nline two\n' });
    await expect(fullRunner(process.execPath, ['-e', 'process.exit(3)'], undefined, 'x'.repeat(1 << 22))).resolves.toMatchObject({ exitCode: 3 });
    const failed = await fullRunner('/not/there', [], undefined, 'SECRET');
    expect(failed.exitCode).toBe(1);
    expect(failed.stdout + failed.stderr).not.toContain('SECRET');
  });
});

// `zforge <command> --help` and wrong options of setup and check.
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { badOption, helpFor, wantsHelp } from '../src/member/help.js';
import { memberMain } from '../src/member/main.js';
import { SETUP_USAGE } from '../src/member/setup.js';
import type { Runner } from '../src/member/project.js';

let outside: string;
beforeAll(() => {
  outside = realpathSync(mkdtempSync(join(tmpdir(), 'member-help-')));
});
afterAll(() => rmSync(outside, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const COMMANDS = ['setup', 'check', 'settings', 'update', 'run', 'identity'];
/** Starts no program: any call fails the test. */
const none: Runner = async (file) => {
  throw new Error(`started ${file}`);
};

async function member(argv: string[]): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  const code = await memberMain(argv, { cwd: outside, run: none, settingsRun: none as never });
  o.mockRestore();
  e.mockRestore();
  return { code, out, err };
}

describe('help of a command', () => {
  it.each(COMMANDS)('%s: --help, -h and help <command> print the same, start nothing and need no repository', async (c) => {
    const long = await member([c, '--help']);
    expect(long).toMatchObject({ code: 0, err: '' });
    expect(long.out).toBe(helpFor(c));
    expect(long.out).toContain(`zforge ${c}`);
    expect(await member([c, '-h'])).toEqual(long);
    expect(await member(['help', c])).toEqual(long);
    for (const line of long.out.split('\n')) expect(line.length, line).toBeLessThanOrEqual(100);
  });

  it('settings set and unset print the settings help', async () => {
    const help = (await member(['settings', '--help'])).out;
    for (const argv of [['settings', 'set', '--help'], ['settings', 'unset', '-h']]) expect(await member(argv)).toEqual({ code: 0, out: help, err: '' });
  });

  it('help prints what --help prints, and help of no command is wrong use', async () => {
    expect(await member(['help'])).toEqual(await member(['--help']));
    expect(await member(['help', '--all'])).toEqual(await member(['--help', '--all']));
    const r = await member(['help', 'nonsense']);
    expect(r).toMatchObject({ code: 2, out: '' });
  });

  it.each(['--help', '-h'])('help %s prints the general help', async (flag) => {
    expect(await member(['help', flag])).toEqual(await member(['--help']));
  });

  it('the settings help names --config, and the update help that --yes can start paid runs', () => {
    expect(helpFor('settings')).toContain('  --config <file>');
    expect(helpFor('update')).toMatch(/--yes [^]{0,90}--open-changes[^]{0,80}paid runs/);
  });

  it('the setup help names every flag, its groups and two examples', () => {
    const help = helpFor('setup')!;
    for (const flag of SETUP_USAGE.match(/--[a-z-]+/g)!) expect(help, flag).toContain(`  ${flag}`);
    for (const group of ['Your project', 'Agents', 'Deploy', 'People', 'How it runs']) expect(help).toContain(`\n${group}\n`);
    expect(help).toContain('Run it in a clone of your project. It asks, and changes nothing before you say yes.');
    expect(help).toContain('zforge setup --dry-run\n');
    expect(help).toContain('zforge setup --agents key --deploy none --high-risk none --yes --yes-github\n');
    expect(help).toContain('https://github.com/iAveshh/zenith-forge/blob/main/docs/get-started.md');
  });

  it('--help as the value of an option, or after --, is not a request for help', () => {
    expect(wantsHelp(['--help'])).toBe(true);
    expect(wantsHelp(['--yes', '-h'])).toBe(true);
    expect(wantsHelp(['set', 'client', '--', '--help'])).toBe(false);
    expect(wantsHelp(['--test', '--help'])).toBe(false);
    expect(wantsHelp(['--client', '-h'])).toBe(false);
    expect(wantsHelp(['--yes', '--help', '--'])).toBe(true);
  });

  it('settings set client -- --help is not answered with help', async () => {
    // It goes to `settings set`, which looks for the repository first.
    expect(await member(['settings', 'set', 'client', '--', '--help'])).toEqual({ code: 1, out: '', err: 'error: started git\n' });
  });
});

describe('a wrong option', () => {
  it.each(['setup', 'check'])('%s names the option and where the options are', async (c) => {
    expect(await member([c, '--tests', 'x'])).toEqual({ code: 2, out: '', err: `unknown option --tests: zforge ${c} --help lists the options\n` });
    expect(await member([c, 'sk-secret'])).toEqual({ code: 2, out: '', err: `${c} takes only options: zforge ${c} --help lists them\n` });
  });

  it('an option without its value', async () => {
    for (const argv of [['setup', '--test'], ['setup', '--test', '--yes']]) {
      expect(await member(argv)).toEqual({ code: 2, out: '', err: '--test needs a value: zforge setup --help lists the options\n' });
    }
    expect((await member(['setup', '--yes=sk-secret'])).err).toBe('--yes takes no value: zforge setup --help lists the options\n');
  });

  it('a name that could be a secret is not repeated', () => {
    const e = Object.assign(new TypeError("Unknown option '--sk_ant_api03_1234'"), { code: 'ERR_PARSE_ARGS_UNKNOWN_OPTION' });
    expect(badOption('setup', e).message).toBe('unknown option: zforge setup --help lists the options');
  });
});

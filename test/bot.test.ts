import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { BOT_EMAIL, BOT_NAME } from '../src/bot.js';
import { renderWorkflow } from '../src/ci/workflow.js';
import { loadConfig } from '../src/config/load.js';
import { getAdapter } from '../src/harness/index.js';
import { freshFixture } from './helpers/fresh-fixture.js';

const tmp = mkdtempSync(join(tmpdir(), 'bot-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('the committing bot', () => {
  it('a commit made with the constants is found by the pattern the workflow looks for, and another address is not', () => {
    const config = freshFixture(tmp);
    writeFileSync(config, `${readFileSync(config, 'utf8')}localHarnesses:\n  - claude-code\n`);
    const cfg = loadConfig(config);
    const workflow = renderWorkflow(cfg, getAdapter('claude-code'), { inlinePrelude: true });
    const pattern = /--committer='([^']+)'/.exec(workflow)?.[1];
    expect(pattern).toBeDefined();

    const git = (...args: string[]): string => {
      const r = spawnSync('git', ['-C', tmp, ...args], { encoding: 'utf8' });
      expect(r.status, r.stderr).toBe(0);
      return r.stdout.trim();
    };
    const commit = (subject: string, email: string): void => {
      git('-c', `user.name=${BOT_NAME}`, '-c', `user.email=${email}`, 'commit', '-q', '--allow-empty', '-m', subject);
    };
    git('init', '-q');
    commit('ours', BOT_EMAIL);
    commit('the dot is a dot', BOT_EMAIL.replace('.', 'x'));
    expect(git('log', '--format=%s', `--committer=${pattern}`)).toBe('ours');
  });
});

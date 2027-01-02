// The stand-in `gh` of acceptance/alerts: zforge calls it several times at once, so no call or change may get lost.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

let dir: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'zforge-alerts-gh-'));
  copyFileSync('acceptance/alerts/gh.cjs', join(dir, 'gh.cjs'));
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ repository: { private: true }, issues: [], comments: [], pulls: [], calls: [], next: 100 }));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const gh = (...args: string[]): Promise<{ status: number | null; stderr: string }> =>
  new Promise((resolve) => {
    const child = spawn(process.execPath, [join(dir, 'gh.cjs'), 'api', ...args], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => (stderr += d));
    child.on('close', (status) => resolve({ status, stderr }));
  });

describe('the stand-in gh', () => {
  it('keeps every call and change of calls made at once, and leaves no lock behind', async () => {
    const input = join(dir, 'input.json');
    writeFileSync(input, JSON.stringify({ body: 'x'.repeat(200_000) }));
    const calls = Array.from({ length: 24 }, (_, i) => (i % 2 === 0
      ? gh('-X', 'POST', 'repos/o/r/issues/1/comments', '--input', input)
      : gh('repos/o/r/issues/1/comments')));
    for (const r of await Promise.all(calls)) expect(r).toEqual({ status: 0, stderr: '' });
    const s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) as { comments: unknown[]; calls: unknown[] };
    expect([s.comments.length, s.calls.length]).toEqual([12, 24]);
    // Also after a call that it does not know.
    expect((await gh('repos/o/r/unknown')).status).toBe(1);
    expect(readdirSync(dir).sort()).toEqual(['gh.cjs', 'input.json', 'state.json']);
  }, 60_000);
});

// What one run of the scan program says and leaves when the system gets in the way: a temporary folder where nothing
// may start, and a folder that cannot be removed (Windows, while a virus scanner holds the program that just ended).
import { mkdirSync, mkdtempSync, readFileSync, rmSync, type RmOptions } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runBetterleaks } from '../src/scan/betterleaks.js';
import { scanText } from '../src/scan/keys.js';
import { standIn } from './helpers/scan.js';

const fault = vi.hoisted(() => ({ spawn: '', held: false, removals: [] as { path: string; options: unknown }[] }));
vi.mock('node:child_process', async (original) => {
  const real = await original<typeof import('node:child_process')>();
  const spawn = ((...args: Parameters<typeof real.spawn>) => {
    if (fault.spawn !== '') throw Object.assign(new Error('spawn'), { code: fault.spawn });
    return real.spawn(...args);
  }) as typeof real.spawn;
  return { ...real, default: real, spawn };
});
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  const rm = (path: string, options?: RmOptions): void => {
    fault.removals.push({ path: String(path), options });
    if (fault.held && /zforge-keys-|report\.json$|betterleaks(\.exe)?$/.test(String(path))) throw Object.assign(new Error('held'), { code: 'EPERM' });
    fs.rmSync(path, options);
  };
  return { ...fs, default: fs, rmSync: rm };
});

const posix = process.platform !== 'win32';
const REPORT = `cat > "$out" <<'END'\n{"scan":{"state":"complete"},"findings":[]}\nEND`;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'zforge-scan-run-'));
  // The folders that a held run leaves behind go with the test's own folder.
  mkdirSync(join(root, 'tmp'));
  for (const v of ['TMPDIR', 'TEMP', 'TMP']) vi.stubEnv(v, join(root, 'tmp'));
});
afterEach(() => {
  Object.assign(fault, { spawn: '', held: false, removals: [] });
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe.skipIf(!posix)('a run of the scan program, with a stand-in', () => {
  const scan = () => scanText({ program: standIn(join(root, 'bin'), REPORT), files: [], message: 'm' });

  it('says that the temporary folder does not allow programs to run, and what to do', async () => {
    fault.spawn = 'EACCES';
    const r = await runBetterleaks({ program: standIn(join(root, 'bin'), REPORT), mode: ['filesystem', 'x'], cwd: root });
    expect(r).toEqual({ ok: false, detail: 'the temporary folder does not allow programs to run (set TMPDIR to one that does)' });
  });

  it('names the code of another failure to start', async () => {
    fault.spawn = 'EPERM';
    const r = await runBetterleaks({ program: standIn(join(root, 'bin'), REPORT), mode: ['filesystem', 'x'], cwd: root });
    expect(r).toEqual({ ok: false, detail: 'the program did not start (EPERM)' });
  });

  it('keeps a good result when the program and the folder cannot be removed', async () => {
    fault.held = true;
    expect(await scan()).toEqual({ ok: true, findings: [] });
  });

  it('asks for more tries on every removal of a run', async () => {
    await scan();
    const ofRun = fault.removals.filter((r) => /zforge-keys-/.test(r.path));
    expect(ofRun.length).toBeGreaterThanOrEqual(3);
    for (const r of ofRun) expect(r.options).toMatchObject({ recursive: true, force: true, maxRetries: 3 });
  });
});

describe('the real program of a test run', () => {
  it('is only the one that ZFORGE_BETTERLEAKS names', () => {
    for (const f of ['test/helpers/scan.ts', 'test/workflow-exec-pipeline-scan-2.test.ts']) expect(readFileSync(f, 'utf8'), f).not.toContain('/tmp/sec');
  });
});

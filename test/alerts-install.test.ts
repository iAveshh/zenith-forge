// zforge-alerts.yml through install: written with `alerts`, refused when edited, deleted again without it.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALERTS_WORKFLOW, renderAlertsWorkflow } from '../src/ci/alerts-workflow.js';
import { loadConfig } from '../src/config/load.js';
import { installZforge, type InstallOptions } from '../src/install/install.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

const SHIPPED = (JSON.parse(readFileSync(resolve('core/action-pins.json'), 'utf8')) as { pins: Record<string, string> }).pins;
const BLOCK = 'alerts:\n  source: sentry\n  url: https://sentry.io\n  organization: acme\n  project: shop\n';
const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex');
let tmp: string;
let cli: string;
let registry: string;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'zforge-alerts-install-'));
  cli = join(tmp, 'zforge.mjs');
  writeFileSync(cli, '// zforge\n');
  registry = freshRegistry(tmp);
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

interface Project {
  d: string;
  install(extra?: Partial<InstallOptions>): ReturnType<typeof installZforge>;
  alerts(on: boolean): void;
  read(path?: string): string;
  edit(change: (s: string) => string): void;
  manifest(): Record<string, string>;
}

function project(): Project {
  const d = mkdtempSync(join(tmp, 'repo-'));
  spawnSync('git', ['init', '-q', d]);
  const install = (extra: Partial<InstallOptions> = {}) => installZforge({ target: d, harness: 'claude-code', client: 'acme', cliPath: cli, registryPath: registry, ...extra });
  install();
  const yaml = join(d, 'zforge.yaml');
  const plain = readFileSync(yaml, 'utf8');
  const read = (path = ALERTS_WORKFLOW): string => readFileSync(join(d, path), 'utf8');
  return {
    d, install, read,
    alerts: (on) => writeFileSync(yaml, on ? `${plain}\n${BLOCK}` : plain),
    edit: (change) => writeFileSync(join(d, ALERTS_WORKFLOW), change(read())),
    manifest: () => (JSON.parse(read('.zforge/MANIFEST.json')) as { files: Record<string, string> }).files,
  };
}

describe('install with alerts', () => {
  it('writes nothing of it without `alerts`', () => {
    const p = project();
    expect(existsSync(join(p.d, ALERTS_WORKFLOW))).toBe(false);
    expect(Object.keys(p.manifest())).not.toContain(ALERTS_WORKFLOW);
    expect(p.install().removed).toEqual([]);
  });

  it('writes the workflow, notes it in the manifest and says which secret to set', () => {
    const p = project();
    p.alerts(true);
    const r = p.install();
    expect(r.written).toContain(ALERTS_WORKFLOW);
    expect(p.read()).toBe(renderAlertsWorkflow(loadConfig(join(p.d, 'zforge.yaml')), { pins: SHIPPED }));
    expect(p.manifest()[ALERTS_WORKFLOW]).toBe(sha256(p.read()));
    expect(r.next.join('\n')).toContain('gh secret set ALERTS_TOKEN --env zforge-alerts');
    expect(p.install().unchanged).toContain(ALERTS_WORKFLOW);
  });

  it('writes it for a command of the project, and names its secrets', () => {
    const p = project();
    p.alerts(true);
    p.install();
    const yaml = join(p.d, 'zforge.yaml');
    writeFileSync(yaml, readFileSync(yaml, 'utf8').replace(BLOCK, 'alerts:\n  source: command\n  command: node scripts/alerts.mjs\n  secrets: [MY_TOOL_TOKEN]\n'));
    const r = p.install();
    expect(r.written).toContain(ALERTS_WORKFLOW);
    expect(p.read()).toContain('Run the alerts command');
    expect(r.next.join('\n')).toContain('gh secret set MY_TOOL_TOKEN --env zforge-alerts');
    expect(r.next.join('\n')).not.toContain('ALERTS_TOKEN');
  });

  it('leaves an edited file alone, and takes one with only another ref', () => {
    const p = project();
    p.alerts(true);
    p.install();
    const written = p.read();
    p.edit((s) => s.replace(/(actions\/checkout)@[0-9a-f]{40}/g, '$1@v7'));
    const again = p.install();
    expect(again.written).toContain(ALERTS_WORKFLOW);
    expect(again.warnings.join('\n')).toContain(`${ALERTS_WORKFLOW}: actions/checkout@v7 was replaced`);
    expect(p.read()).toBe(written);
    p.edit((s) => `${s}# mine\n`);
    const r = p.install();
    expect(r.skipped).toContain(ALERTS_WORKFLOW);
    expect(p.read()).toBe(`${written}# mine\n`);
    expect(p.manifest()[ALERTS_WORKFLOW]).toBe(sha256(written));
  });

  it('deletes an unedited file when `alerts` is taken out', () => {
    const p = project();
    p.alerts(true);
    p.install();
    p.alerts(false);
    const r = p.install();
    expect(r.removed).toEqual([ALERTS_WORKFLOW]);
    expect(existsSync(join(p.d, ALERTS_WORKFLOW))).toBe(false);
    expect(Object.keys(p.manifest())).not.toContain(ALERTS_WORKFLOW);
    expect(p.install().removed).toEqual([]);
  });

  it('keeps an edited one with a warning, and deletes it only when it is named', () => {
    const p = project();
    p.alerts(true);
    p.install();
    p.edit((s) => `${s}# mine\n`);
    p.alerts(false);
    const r = p.install();
    expect(r.removed).toEqual([]);
    expect(p.read()).toContain('# mine');
    expect(r.warnings.join('\n')).toContain(`${ALERTS_WORKFLOW}: alerts is not set any more, but the file was edited`);
    expect(Object.keys(p.manifest())).not.toContain(ALERTS_WORKFLOW);

    const q = project();
    q.alerts(true);
    q.install();
    q.edit((s) => `${s}# mine\n`);
    q.alerts(false);
    expect(q.install({ replace: [ALERTS_WORKFLOW] }).removed).toEqual([ALERTS_WORKFLOW]);
  });

  it('never deletes a file of that name that it did not write', () => {
    const p = project();
    p.alerts(true);
    p.install();
    rmSync(join(p.d, ALERTS_WORKFLOW));
    p.alerts(false);
    p.install();
    writeFileSync(join(p.d, ALERTS_WORKFLOW), 'name: ours\n');
    expect(p.install({ force: true }).removed).toEqual([]);
    expect(p.read()).toBe('name: ours\n');
  });
});

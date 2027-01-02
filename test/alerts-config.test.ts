// The `alerts` block of zforge.yaml, and the key that only the alerts workflow holds.
import { describe, expect, it } from 'vitest';
import { needs } from '../src/cli/settings.js';
import { zforgeConfigSchema } from '../src/config/schema.js';

type Obj = Record<string, any>;

const base = (): Obj => ({
  client: 'acme',
  agents: [{ harness: 'claude-code', auth: 'anthropic-key' }],
  stack: { language: 'typescript', testCommand: 'npm test' },
  codeHost: { kind: 'github', defaultBranch: 'main' },
  deploy: { adapter: 'command', command: './deploy.sh', environment: 'staging' },
});
const alerts = { source: 'sentry', url: 'https://sentry.io', organization: 'acme', project: 'shop' };
const parsed = (a: Obj) => zforgeConfigSchema.safeParse({ ...base(), alerts: a });
const errors = (a: Obj): string => JSON.stringify(parsed(a).error?.issues ?? []);

describe('alerts in zforge.yaml', () => {
  it('stays absent when it is not set', () => {
    expect(zforgeConfigSchema.parse(base())).not.toHaveProperty('alerts');
  });

  it('gets the defaults', () => {
    expect(zforgeConfigSchema.parse({ ...base(), alerts }).alerts).toEqual({
      ...alerts, environment: 'production', everyMinutes: 60, minEvents: 10, maxNewPerDay: 3, maxOpen: 10, publicTickets: false,
    });
    expect(parsed({ ...alerts, source: 'glitchtip', url: 'https://errors.example.com:8443/glitchtip', everyMinutes: 1440 }).success).toBe(true);
  });

  it.each(['source', 'url', 'organization', 'project'])('needs %s, and assumes no sentry.io', (key) => {
    const a: Obj = { ...alerts };
    delete a[key];
    expect(errors(a)).toContain(key);
  });

  it.each([
    'http://sentry.io', 'https://', 'sentry.io', 'https://user@sentry.io', 'https://u:p@sentry.io', 'https://sentry.io/?a=1', 'https://sentry.io/?', 'https://sentry.io/#x',
    'https://sen try.io', 'https://sentry.io/\n',
  ])('refuses the url %j', (url) => {
    expect(errors({ ...alerts, url })).toContain('url');
  });

  it.each(['organization', 'project'])('takes only a short name as %s', (key) => {
    for (const bad of ['', 'Acme', '-acme', 'a b', 'a/b', 'a'.repeat(101)]) expect(parsed({ ...alerts, [key]: bad }).success, bad).toBe(false);
    expect(parsed({ ...alerts, [key]: `a_${'b-'.repeat(40)}` }).success).toBe(true);
  });

  it('refuses another source, another interval, an unknown key and odd numbers', () => {
    for (const bad of [
      { source: 'datadog' }, { everyMinutes: 45 }, { token: 'x' }, { minEvents: 0 }, { maxNewPerDay: 1.5 }, { maxOpen: 0 },
      { environment: 'a b' }, { environment: '' },
    ]) expect(parsed({ ...alerts, ...bad }).success, JSON.stringify(bad)).toBe(false);
  });

  const command = { source: 'command', command: 'node scripts/alerts.mjs' };
  const own = (a: Obj) => zforgeConfigSchema.safeParse({ ...base(), alerts: { ...command, ...a } });

  it('takes a command of one line with its secrets, and needs no address', () => {
    expect(own({}).data?.alerts).toMatchObject({ ...command, environment: 'production', everyMinutes: 60 });
    expect(own({ secrets: ['MY_TOOL_TOKEN'] }).success).toBe(true);
    expect(errors({ source: 'command' })).toContain('command');
    for (const bad of [{ command: '' }, { command: 'a\nb' }, { secrets: ['a b'] }, { secrets: ['X', 'X'] }]) expect(own(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it.each(['url', 'organization', 'project'])('refuses %s with a command', (key) => {
    expect(JSON.stringify(own({ [key]: (alerts as Obj)[key] }).error?.issues)).toContain(key);
  });

  it.each(['command', 'secrets'])('refuses %s without source: command', (key) => {
    expect(errors({ ...alerts, [key]: key === 'command' ? 'x' : ['X'] })).toContain(key);
  });

  it.each([
    'ANTHROPIC_API_KEY', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'ZFORGE_GITHUB_APP_KEY', 'ALERTS_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN', 'PATH', 'HOME', 'LANG', 'NODE_OPTIONS',
  ])('does not give %s to the command', (name) => {
    expect(JSON.stringify(own({ secrets: [name] }).error?.issues)).toContain(name === 'PATH' ? 'reserved' : 'secrets');
  });

  it('asks for the secrets of the command, not for ALERTS_TOKEN', () => {
    const names = (a: Obj): string[] => needs(zforgeConfigSchema.parse({ ...base(), alerts: a }), 'o/r', false).filter((n) => n.alerts === true).map((n) => n.name);
    expect(names(alerts)).toEqual(['zforge-alerts', 'ALERTS_TOKEN']);
    expect(names({ ...command, secrets: ['A_TOKEN', 'B_TOKEN'] })).toEqual(['zforge-alerts', 'A_TOKEN', 'B_TOKEN']);
    expect(names(command)).toEqual(['zforge-alerts']);
  });

  it('keeps ALERTS_TOKEN from the deploy command and from the agent', () => {
    const deploy = zforgeConfigSchema.safeParse({ ...base(), deploy: { ...base()['deploy'], secrets: ['ALERTS_TOKEN'] } });
    expect(JSON.stringify(deploy.error?.issues)).toContain('deploy.secrets may not include ALERTS_TOKEN');
    const agent = zforgeConfigSchema.safeParse({
      ...base(),
      agents: [{ harness: 'copilot', auth: 'openai-compatible', version: '1.2.3', model: 'm', baseUrl: 'https://llm.example.com/v1', secret: 'ALERTS_TOKEN' }],
    });
    expect(JSON.stringify(agent.error?.issues)).toContain('ALERTS_TOKEN is the key of the alerts workflow');
  });
});

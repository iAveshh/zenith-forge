// The `alerts` block of zforge.yaml, and the key that only the alerts workflow holds.
import { describe, expect, it } from 'vitest';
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
      { source: 'command' }, { source: 'datadog' }, { everyMinutes: 45 }, { token: 'x' }, { minEvents: 0 }, { maxNewPerDay: 1.5 }, { maxOpen: 0 },
      { environment: 'a b' }, { environment: '' },
    ]) expect(parsed({ ...alerts, ...bad }).success, JSON.stringify(bad)).toBe(false);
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

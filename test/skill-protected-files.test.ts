import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { PROTECTED_PATHS } from '../src/install/install.js';

describe('W69: the spec and plan agents know who changes a protected file', () => {
  it.each(['zforge-intake', 'zforge-plan'])('%s', (skill) => {
    const text = readFileSync(`core/skills/${skill}/SKILL.md`, 'utf8');
    const line = text.split('\n').find((l) => l.includes('protected files'));
    expect(line).toContain('changed by a person on the default branch, never on this change\'s branch');
    expect(line).toContain('as a step for a person on the default branch, before the build');
    // Every path it names is one zforge protects.
    for (const [, path] of line!.matchAll(/`([^`]+)`/g)) expect(PROTECTED_PATHS).toContain(path!.replace(/\/$/, ''));
  });
});

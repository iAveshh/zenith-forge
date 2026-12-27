/** The example lines the skills give an agent are read by the code that shows them to a person. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { verifiedPoints } from '../src/evidence/document.js';
import { postGate, type GateClient } from '../src/github/gate.js';
import { howToAnswer } from '../src/review/post.js';

const skill = (name: string): string => readFileSync(`core/skills/zforge-${name}/SKILL.md`, 'utf8');
const lines = (name: string, re: RegExp): string[] => skill(name).split('\n').map((l) => l.trim()).filter((l) => re.test(l));

describe('the example lines in the skills', () => {
  it('verify: the AC lines become table rows', () => {
    const acs = lines('verify', /^- AC\d/);
    expect(acs).toHaveLength(2);
    expect(verifiedPoints(acs.join('\n'), 2)?.points.map((p) => p.result)).toEqual(['Passed', 'Not verified']);
  });

  it('plan: the task title is listed for the person who approves the plan', async () => {
    const title = /`(### Task 1: [^`]+)`/.exec(skill('plan'))![1]!;
    const posted: string[] = [];
    const gh = { issueComments: async () => [], comment: async (_: number, body: string) => { posted.push(body); } } as unknown as GateClient;
    await postGate(gh, { kind: 'plan-ready', pr: 1, at: 'T', tier: 'low', requesters: [], doc: `${title}\n` });
    expect(posted[0]).toContain(`- ${title.slice('### '.length)}`);
  });

  it('review: the lettered choices give a letter as the example answer', () => {
    const choices = lines('review', /^- \*\*[ab]\)\*\*/);
    expect(choices).toHaveLength(2);
    expect(howToAnswer('f-1', 'thread', choices.join('\n'))).toContain('`/decide a`');
  });
});

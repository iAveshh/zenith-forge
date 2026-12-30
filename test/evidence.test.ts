// NOTE: test/fixtures/claude-run.json is HAND-WRITTEN. The field name
// `total_cost_usd` and the top-level result-object shape are CONFIRMED against a
// real claude 2.1.319 error-run (fixture claude-run-real-error.json); a
// successful-run value remains unseen.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, existsSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scrubSecrets, scrubTail } from '../src/evidence/scrub.js';
import { createEvidenceFolder, docStandardOf, writeEvidence } from '../src/evidence/folder.js';
import { verifyEvidence } from '../src/evidence/verify.js';
import { recordCheckpoint, requiredCheckpointsBefore } from '../src/checkpoints/checkpoints.js';
import { GOOD_PR, GOOD_SPEC } from './helpers/docs.js';
import { addRuns, extractCost, extractTokens, parseCost } from '../src/evidence/cost.js';

const fixture = JSON.parse(
  readFileSync(new URL('./fixtures/claude-run.json', import.meta.url), 'utf8'),
);

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'evidence-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('scrubSecrets', () => {
  it.each([
    ['ghp_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['gho_abcdefghijklmnopqrstuvwxyz0123456789'],
    ['github_pat_ABCDEFGHIJ0123456789_abcdefghij'],
    ['sk-ant-api03-FAKEFAKEFAKEFAKE0123456789'],
    ['AKIAFAKEFAKEFAKE1234'],
  ])('redacts %s', (tok) => {
    const out = scrubSecrets(`before ${tok} after`);
    expect(out).not.toContain(tok);
    expect(out).toContain('[REDACTED]');
  });

  it('redacts Authorization Bearer values', () => {
    const out = scrubSecrets('Authorization: Bearer abc.def-123');
    expect(out).not.toContain('abc.def-123');
    expect(out).toContain('[REDACTED]');
  });

  it('redacts supplied secret values', () => {
    const out = scrubSecrets('x my-fake-value-9 y my-fake-value-9', ['my-fake-value-9']);
    expect(out).toBe('x [REDACTED] y [REDACTED]');
  });

  it('ignores empty secret values', () => {
    expect(scrubSecrets('abc', [''])).toBe('abc');
  });

  it('redacts JSON-form Authorization header, bare Bearer and Basic', () => {
    const j = scrubSecrets('{"Authorization": "Bearer xyzxyzxyz123"}');
    expect(j).not.toContain('xyzxyzxyz123');
    const b = scrubSecrets('curl -H "x: Bearer abcdefgh12345" url');
    expect(b).not.toContain('abcdefgh12345');
    expect(b).toContain('Bearer [REDACTED]');
    const ba = scrubSecrets('Authorization: Basic dXNlcjpwYXNzd29yZA==');
    expect(ba).not.toContain('dXNlcjpwYXNz');
    expect(scrubSecrets('use Basic dXNlcjpwYXNzd29yZA== here')).not.toContain('dXNlcjpwYXNz');
  });

  it('redacts tokens glued to other text', () => {
    for (const t of ['x_ghp_abcdefghijklmnopqrstuvwx', 'tokenghp_abcdefghijklmnopqrstuvwx']) {
      expect(scrubSecrets(t)).not.toContain('ghp_');
    }
  });

  it.each(['ghs_', 'ghu_', 'ghr_'])('redacts %s tokens', (p) => {
    expect(scrubSecrets(`a ${p}abcdefghij0123456789 b`)).toBe('a [REDACTED] b');
  });

  it('ignores secret values shorter than 4 chars', () => {
    expect(scrubSecrets('a b abc', ['a', 'abc'])).toBe('a b abc');
  });

  it('hides both of two secrets that overlap', () => {
    expect(scrubSecrets('pw=abcdefgh12345678xy', ['abcdefgh1234', '12345678xy'])).toBe('pw=[REDACTED]');
  });

  it('after a cut, drops the head of the original text even when short secrets inside it grow', () => {
    const tail = Array.from({ length: 1400 }, (_, i) => String.fromCharCode(65 + ((i * 7 + (i >> 5)) % 26))).join('');
    const long = `x${'true'.repeat(400)}${tail}`;
    // The cut fell one character into a copy of `long`; every `true` inside the fragment is also a secret.
    const out = scrubTail(long.slice(1) + '\nok'.repeat(3000), ['true', long], true);
    for (let i = 0; i + 24 <= tail.length; i += 12) expect(out).not.toContain(tail.slice(i, i + 24));
    expect(out).toContain('ok');
  });

  it.each([
    ['us,er:pa55', 'Authorization: Basic us,er:pa55word-rest-of-cred'],
    ['abc\ndefghij', 'Authorization: Bearer abc\ndefghij-more'],
  ])('hides the rest of a header value after a secret holding a character that ends one (%j)', (secret, text) => {
    expect(scrubSecrets(text, [secret])).toBe('Authorization: [REDACTED]');
  });

  it('leaves plain code unchanged', () => {
    const code = 'export function add(a: number, b: number) { return a + b; }';
    expect(scrubSecrets(code)).toBe(code);
  });
});

describe('evidence folder', () => {
  const meta = { zforgeVersion: '1.0.0', harness: 'claude-code', tier: 'high' } as const;

  it('writes meta.json with tier and harness', () => {
    const f = createEvidenceFolder(dir, 'chg-1', meta);
    const m = JSON.parse(readFileSync(join(f.root, 'meta.json'), 'utf8'));
    expect(m.tier).toBe('high');
    expect(m.harness).toBe('claude-code');
    expect(f.changeId).toBe('chg-1');
  });

  it('never writes a ticket token to disk', () => {
    const f = createEvidenceFolder(dir, 'chg-2', meta);
    const p = writeEvidence(f, 'ticket.md', 'deploy with ghp_abcdefghijklmnopqrstuvwxyz0123456789 please');
    const disk = readFileSync(p, 'utf8');
    expect(disk).not.toContain('ghp_');
    expect(disk).toContain('[REDACTED]');
  });

  it('scrubs secretValues through writeEvidence', () => {
    const f = createEvidenceFolder(dir, 'chg-sv', meta);
    const p = writeEvidence(f, 'a.txt', 'pw=hunter2-fake ok', ['hunter2-fake']);
    expect(readFileSync(p, 'utf8')).toBe('pw=[REDACTED] ok');
  });

  it('allows ..foo names but rejects ../x', () => {
    const f = createEvidenceFolder(dir, 'chg-dots', meta);
    expect(() => writeEvidence(f, '..foo', 'y')).not.toThrow();
    expect(() => writeEvidence(f, '../x', 'y')).toThrow();
  });

  it('rejects changeIds containing a path separator', () => {
    expect(() => createEvidenceFolder(dir, 'a/b', meta)).toThrow();
    expect(() => createEvidenceFolder(dir, 'a\\b', meta)).toThrow();
  });

  it('rejects names escaping the folder', () => {
    const f = createEvidenceFolder(dir, 'chg-3', meta);
    expect(() => writeEvidence(f, '../x', 'y')).toThrow();
    expect(() => writeEvidence(f, '/tmp/abs-evidence-x', 'y')).toThrow();
    expect(existsSync(join(f.root, '..', 'x'))).toBe(false);
  });

  it('records gates in meta.json', () => {
    const f = createEvidenceFolder(dir, 'chg-g', { ...meta, gates: ['spec', 'deploy'] });
    expect(JSON.parse(readFileSync(join(f.root, 'meta.json'), 'utf8')).gates).toEqual(['spec', 'deploy']);
  });

  it('rejects writes through a symlinked directory pointing outside the folder', () => {
    const f = createEvidenceFolder(dir, 'chg-sym', meta);
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    try {
      symlinkSync(outside, join(f.root, 'link'));
      expect(() => writeEvidence(f, 'link/x.txt', 'y')).toThrow(/escapes/);
      expect(() => writeEvidence(f, 'link/new/x.txt', 'y')).toThrow(/escapes/);
      expect(existsSync(join(outside, 'x.txt'))).toBe(false);
      expect(existsSync(join(outside, 'new'))).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects a dangling symlink as the final component', () => {
    const f = createEvidenceFolder(dir, 'chg-dangle', meta);
    const outside = mkdtempSync(join(tmpdir(), 'outside-'));
    try {
      const target = join(outside, 'pwned.txt');
      symlinkSync(target, join(f.root, 'dangling.txt'));
      expect(() => writeEvidence(f, 'dangling.txt', 'y')).toThrow(/escapes/);
      expect(existsSync(target)).toBe(false);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('rejects changeIds escaping the base dir', () => {
    expect(() => createEvidenceFolder(dir, '../evil', meta)).toThrow();
  });
});

describe('extractCost', () => {
  it('reads total_cost_usd from the fixture', () => {
    expect(extractCost(fixture)).toBe(0.0123);
  });
  it.each([[{}], [null], ['x'], [{ total_cost_usd: '1' }], [{ total_cost_usd: NaN }], [{ total_cost_usd: Infinity }], [{ total_cost_usd: -1 }]])(
    'returns null for %j',
    (v) => {
      expect(extractCost(v)).toBeNull();
    },
  );
});

describe('extractTokens', () => {
  const use = { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: 0.1 };
  it('sums modelUsage over the models', () => {
    expect(extractTokens({ modelUsage: { a: use, b: use }, usage: { input_tokens: 999 } })).toEqual({ input: 2, cacheWrite: 8, cacheRead: 6, output: 4 });
  });
  it.each([
    [{}], [null], [{ modelUsage: {} }], [{ modelUsage: [] }], [{ modelUsage: 'x' }], [{ modelUsage: { a: null } }],
    [{ modelUsage: { a: { ...use, inputTokens: -1 } } }], [{ modelUsage: { a: { ...use, outputTokens: 1.5 } } }],
    [{ modelUsage: { a: { ...use, cacheReadInputTokens: '3' } } }], [{ modelUsage: { a: { inputTokens: 1 } } }],
    [{ modelUsage: { a: { ...use, inputTokens: Number.MAX_SAFE_INTEGER }, b: use } }],
    [{ subtype: 'error_during_execution', total_cost_usd: 0, modelUsage: { a: use } }],
  ])('is null (unknown, never 0) for %j', (v) => {
    expect(extractTokens(v)).toBeNull();
  });
});

describe('cost of a crashed run', () => {
  it('is unknown when Claude Code zeroed it', () => {
    expect(extractCost({ subtype: 'error_during_execution', total_cost_usd: 0 })).toBeNull();
    expect(extractCost({ subtype: 'error_during_execution', total_cost_usd: 0.5 })).toBe(0.5);
    expect(extractCost({ subtype: 'success', is_error: true, total_cost_usd: 0 })).toBe(0);
  });
});

describe('cost.json', () => {
  const tokens = { input: 1, cacheWrite: 2, cacheRead: 3, output: 4 };
  const run = { stage: 'build', model: null, costUsd: 1, tokens, billing: 'licence', failed: true };
  const text = (r: unknown): string => JSON.stringify({ costUsd: 1, runs: [r] });
  it('keeps tokens, billing and failed, and a file without them stays valid', () => {
    expect(parseCost(text(run)).runs).toEqual([run]);
    expect(parseCost(text({ stage: 'build', model: null, costUsd: null })).runs).toHaveLength(1);
    expect(addRuns(parseCost(text(run)), [{ stage: 'verify', model: null, costUsd: null }], true)).toMatchObject({ costUsd: 1, runs: [run, { stage: 'verify' }] });
  });
  it.each([
    [{ ...run, tokens: null }], [{ ...run, tokens: {} }], [{ ...run, tokens: { ...tokens, input: -1 } }], [{ ...run, tokens: { ...tokens, output: 1.5 } }],
    [{ ...run, tokens: { ...tokens, output: 1e300 } }], [{ ...run, tokens: { ...tokens, cacheRead: '1' } }], [{ ...run, billing: 'free' }], [{ ...run, failed: 'yes' }],
  ])('is corrupt with %j', (r) => {
    expect(() => parseCost(text(r))).toThrow('cost.json is corrupt');
  });
});

describe('documentation standard in verification', () => {
  const fill = (id: string, docStandard: boolean) => {
    const f = createEvidenceFolder(dir, id, { zforgeVersion: '1', harness: null, tier: 'low', gates: [], ...(docStandard ? { docStandard: 1 as const } : {}) });
    for (const n of ['plan.md', 'test-output.txt', 'review.md']) writeEvidence(f, n, 'x');
    writeEvidence(f, 'test-result.json', '{"exitCode":0}');
    writeEvidence(f, 'cost.json', '{"costUsd":1}');
    for (const id of requiredCheckpointsBefore('done', 'low')) recordCheckpoint(f, { id, source: 'reviewer-subagent', summary: 's', at: 'now' });
    return f;
  };

  it('docStandardOf reads only the exact marker', () => {
    expect(docStandardOf({ docStandard: 2 })).toBe(2);
    expect(docStandardOf({ docStandard: 3 })).toBe(3);
    expect(docStandardOf({ docStandard: 4 })).toBe(0);
    expect(docStandardOf({ docStandard: 0 })).toBe(0);
    expect(docStandardOf({ docStandard: '2' })).toBe(0);
    expect(docStandardOf({ docStandard: 1 })).toBe(1);
    expect(docStandardOf({ docStandard: '1' })).toBe(0);
    expect(docStandardOf({})).toBe(0);
    expect(docStandardOf(null)).toBe(0);
  });

  it('verify needs a well-formed pr.md when marked, not when unmarked', () => {
    const old = fill('old', false);
    writeEvidence(old, 'spec.md', '# Spec');
    expect(verifyEvidence(old, 'low', [])).toEqual({ complete: true, missing: [] });

    const f = fill('new', true);
    writeEvidence(f, 'spec.md', GOOD_SPEC);
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['pr.md']);
    writeEvidence(f, 'pr.md', '# PR\n\n## Why\nbecause\n');
    const bad = verifyEvidence(f, 'low', []);
    expect(bad.complete).toBe(false);
    expect(bad.missing).toContain('pr.md (missing section: What changed)');
    writeEvidence(f, 'pr.md', GOOD_PR);
    expect(verifyEvidence(f, 'low', [])).toEqual({ complete: true, missing: [] });
    writeEvidence(f, 'spec.md', '# Spec');
    expect(verifyEvidence(f, 'low', []).missing).toContain('spec.md (missing section: Problem)');
  });

  it('standard 3 asks for the AC lines too, and verification does not check the forms of the questions', () => {
    const f = fill('three', false);
    writeEvidence(f, 'meta.json', JSON.stringify({ zforgeVersion: '1', harness: null, tier: 'low', gates: [], docStandard: 3 }));
    const spec = GOOD_SPEC.replace('## Acceptance criteria\nThe thing works.\n', '## Acceptance criteria\n- The thing works.\n').replace(/## Open questions\n[\s\S]*$/, '## Open questions\n- Which colour?\n');
    writeEvidence(f, 'spec.md', spec);
    writeEvidence(f, 'pr.md', GOOD_PR);
    expect(verifyEvidence(f, 'low', []).missing).toEqual(['pr.md (How verified: no line for AC1)']);
    writeEvidence(f, 'pr.md', GOOD_PR.replace('The tests pass.', '- AC1: manual check - passed'));
    expect(verifyEvidence(f, 'low', [])).toEqual({ complete: true, missing: [] });
  });

  it('standard 2 asks pr.md for a line per acceptance criterion; standard 1 does not', () => {
    const spec = GOOD_SPEC.replace('## Acceptance criteria\nThe thing works.\n', '## Acceptance criteria\n- The thing works.\n- [ ] It is logged.\n');
    const pr = (lines: string) => GOOD_PR.replace('## How verified\nThe tests pass.\n', `## How verified\n${lines}\n`);
    const two = fill('two', false);
    writeEvidence(two, 'meta.json', JSON.stringify({ zforgeVersion: '1', harness: null, tier: 'low', gates: [], docStandard: 2 }));
    writeEvidence(two, 'spec.md', spec);
    writeEvidence(two, 'pr.md', pr('- AC1: test/a.test.ts "works" - passed'));
    expect(verifyEvidence(two, 'low', [])).toEqual({ complete: false, missing: ['pr.md (How verified: no line for AC2)'] });
    writeEvidence(two, 'pr.md', pr('- AC1: test/a.test.ts "works" - passed\n- AC2: manual check - not verified'));
    expect(verifyEvidence(two, 'low', [])).toEqual({ complete: true, missing: [] });
    // Standard 2 keeps the standard-1 checks.
    writeEvidence(two, 'pr.md', '# PR\n\n## Why\nbecause\n');
    expect(verifyEvidence(two, 'low', []).missing).toContain('pr.md (missing section: What changed)');
    expect(verifyEvidence(two, 'low', []).missing.some((m) => m.includes('AC'))).toBe(false);
    // Prose criteria ask for nothing (Review Focus 5).
    writeEvidence(two, 'spec.md', GOOD_SPEC);
    writeEvidence(two, 'pr.md', GOOD_PR);
    expect(verifyEvidence(two, 'low', [])).toEqual({ complete: true, missing: [] });
    // A change opened under standard 1 is never asked for AC lines (Review Focus 4).
    const one = fill('one', true);
    writeEvidence(one, 'spec.md', spec);
    writeEvidence(one, 'pr.md', pr('The tests pass.'));
    expect(verifyEvidence(one, 'low', [])).toEqual({ complete: true, missing: [] });
  });

  it('with a Jira key, a marked spec title needs the id', () => {
    const f = fill('jira', true);
    writeEvidence(f, 'spec.md', GOOD_SPEC);
    writeEvidence(f, 'pr.md', GOOD_PR);
    expect(verifyEvidence(f, 'low', []).complete).toBe(true);
    expect(verifyEvidence(f, 'low', [], { jiraKey: 'ABC' }).missing).toEqual(['spec.md (spec title needs a Jira id like ABC-123)']);
  });
});

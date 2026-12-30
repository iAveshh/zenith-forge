import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parse } from 'yaml';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { agentSecretName, zforgeConfigSchema, HARNESS_IDS, type AuthKind, type ZforgeConfig, type Harness } from '../src/config/schema.js';
import { secretValuesFrom } from '../src/evidence/secrets.js';
import { IMPLEMENTED_HARNESSES, getAdapter, loadCoreBundle, type HarnessAdapter } from '../src/harness/index.js';
import { PINNED_ACTIONS, renderWorkflow } from '../src/ci/workflow.js';
import { PROMPT_PLACEHOLDER, runHarnessScript } from '../src/ci/script.js';
import { PROTECTED_OWNED_PATHS, PROTECTED_PATHS, installZforge } from '../src/install/install.js';
import { freshRegistry } from './helpers/fresh-fixture.js';

/**
 * Cross-harness conformance: every IMPLEMENTED adapter must satisfy the same security and shape guarantees. Cursor is
 * DEFERRED (owner decision), so it is only required to refuse. Adding an adapter to IMPLEMENTED_HARNESSES makes it
 * subject to every test below.
 */
type Obj = Record<string, any>;
const CORE = resolve('core');
const core = loadCoreBundle(CORE);
const SKILLS = readdirSync(join(CORE, 'skills')).sort();

const configFor = (harness: Harness): ZforgeConfig =>
  zforgeConfigSchema.parse({
    client: 'c',
    harness,
    ...(harness === 'copilot' ? { harnessVersion: '1.2.3' } : {}),
    stack: { language: 'ts', testCommand: 'npm test' },
    codeHost: { kind: 'github', defaultBranch: 'main' },
    deploy: { adapter: 'command', command: 'echo', environment: 'staging' },
    // The shared guarantees are checked on the render without the AI reviewer, the same for every harness.
    aiReview: { enabled: false },
  });

/** How each adapter spells its flags and rules. A new adapter must add a row here (the test fails loudly otherwise). */
type Syntax = {
  wrap: (c: string) => string;
  unwrap: (r: string) => string | null;
  allowFlag: string;
  denyFlag: string;
};
const SYNTAX: Record<string, Syntax> = {
  'claude-code': {
    allowFlag: '--allowedTools', denyFlag: '--disallowedTools',
    wrap: (c) => `Bash(${c} *)`,
    unwrap: (r) => /^Bash\((.*)\)$/.exec(r)?.[1] ?? null,
  },
  copilot: {
    allowFlag: '--allow-tool', denyFlag: '--deny-tool',
    wrap: (c) => `shell(${c}:*)`,
    unwrap: (r) => /^shell\((.*)\)$/.exec(r)?.[1] ?? null,
  },
};

/** The allow and deny rules an adapter emits for a headless call, from its flags. */
const rulesOf = (id: string, args: string[]): { allow: string[]; deny: string[] } => {
  const syn = SYNTAX[id]!;
  return { allow: list(flagValue(args, syn.allowFlag)), deny: list(flagValue(args, syn.denyFlag)) };
};

/**
 * Blanket-permission flags no adapter may ever emit. Why: each one turns the layered allow/deny model into "agent may
 * do anything" in a job that holds the API key and a write token: `--bare` (skips hooks and settings), `--trust-folder`
 * (admits agent-writable hooks/MCP/plugins), `--dangerously-*` (skip all permission checks), `--allow-all*` /
 * `--yolo` (Copilot: every tool, path or URL), `--force` (overrides safety prompts).
 */
const FORBIDDEN_FLAGS = [/^--bare$/, /^--trust-folder$/, /^--trust(-all-tools)?$/, /^--dangerously-/, /^--allow-all/, /^--yolo$/, /^--force$/];
/** `--permission-mode` values that disable permission checks. */
const FORBIDDEN_MODE_VALUES = ['bypassPermissions'];

const SECRET_PATTERNS = [/sk-ant-[A-Za-z0-9_-]+/, /ghp_[A-Za-z0-9]{10,}/, /github_pat_[A-Za-z0-9_]{10,}/, /gh[ousr]_[A-Za-z0-9]{10,}/, /AKIA[0-9A-Z]{12,}/, /xox[abprs]-[A-Za-z0-9-]{10,}/, /Bearer\s+\S{10,}/i];

/** Dangerous commands every adapter must deny explicitly, in its own syntax. */
const SHARED_DENIED = ['git push --force', 'git reset', 'git config', 'gh pr merge', 'gh api', 'gh secret', 'git worktree'];

/** The sign-in options of each harness, with the extra keys the config requires. A new adapter must add a row. */
const SIGN_INS: Record<string, { auth: AuthKind; model?: string; baseUrl?: string; secret?: string }[]> = {
  'claude-code': [{ auth: 'anthropic-key' }, { auth: 'claude-licence' }, { auth: 'openrouter-key', model: 'anthropic/claude-x' }],
  copilot: [
    { auth: 'copilot-licence' },
    { auth: 'copilot-org' },
    { auth: 'openrouter-key', model: 'openai/gpt-x' },
    // A secret name without TOKEN/KEY/SECRET in it: scrubbing must go by the env name the adapter sets.
    { auth: 'openai-compatible', model: 'm', baseUrl: 'https://llm.example/v1', secret: 'LLM_AUTH' },
  ],
};

const list = (v: string): string[] => v.split(',');
const flagValue = (args: string[], flag: string): string => {
  const i = args.indexOf(flag);
  expect(i, `missing ${flag}`).toBeGreaterThan(-1);
  return args[i + 1]!;
};

describe('adapter registry', () => {
  it('IMPLEMENTED_HARNESSES is exactly the set getAdapter resolves', () => {
    for (const id of IMPLEMENTED_HARNESSES) expect(getAdapter(id).id).toBe(id);
  });
  it.each(HARNESS_IDS.filter((h) => !(IMPLEMENTED_HARNESSES as readonly string[]).includes(h)))('%s is not implemented and getAdapter refuses', (id) => {
    expect(() => getAdapter(id)).toThrow(`adapter not implemented: ${id}`);
  });
  it('cursor is deferred and refuses', () => {
    expect(() => getAdapter('cursor')).toThrow('adapter not implemented: cursor');
    expect(IMPLEMENTED_HARNESSES as readonly string[]).not.toContain('cursor');
  });
  it('every implemented adapter has a syntax row in this test', () => {
    for (const id of IMPLEMENTED_HARNESSES) expect(SYNTAX[id], id).toBeDefined();
  });
});

describe.each(IMPLEMENTED_HARNESSES)('conformance: %s', (id) => {
  const adapter: HarnessAdapter = getAdapter(id);
  const config = configFor(id);

  describe('(a) installFiles', () => {
    const files = adapter.installFiles(core, config);
    const byPath = new Map(files.map((f) => [f.path, f.content]));
    it('contains all eight core skills, byte-identical to core (zforge-ship deleted: its duties are trusted workflow code)', () => {
      expect(SKILLS).toHaveLength(8);
      for (const s of core.skills) {
        const hit = files.filter((f) => f.path.endsWith(`/${s.name}/SKILL.md`));
        expect(hit, s.name).toHaveLength(1);
        expect(hit[0]!.content).toBe(s.content);
      }
      expect(core.skills.map((s) => s.name)).toEqual(SKILLS);
    });
    it('contains the reviewer agent (identical content modulo path) and AGENTS.md', () => {
      const reviewer = core.agents.find((a) => a.name === 'reviewer')!;
      const hit = files.filter((f) => /(^|\/)reviewer(\.agent)?\.md$/.test(f.path));
      expect(hit).toHaveLength(1);
      expect(hit[0]!.content).toBe(reviewer.content);
      expect(byPath.get('AGENTS.md')).toBe(core.agentsMd);
    });
    it('uses only relative POSIX paths without .. or absolute segments, and no duplicates', () => {
      for (const f of files) {
        expect(f.path, f.path).not.toMatch(/^\/|\\|(^|\/)\.\.(\/|$)|(^|\/)\.(\/|$)|\/\/|^[A-Za-z]:/);
        expect(f.path.length).toBeGreaterThan(0);
      }
      expect(new Set(files.map((f) => f.path)).size).toBe(files.length);
    });
    it('is deterministic (same bytes, same order, twice)', () => {
      expect(adapter.installFiles(core, config)).toEqual(files);
    });
  });

  describe('(b) ciAuth', () => {
    it.each(SIGN_INS[id]!)('$auth: at most one credential, scrubbed by its env name, and the config accepts it', (s) => {
      const entry = { harness: id, ...(id === 'copilot' ? { version: '1.2.3' } : {}), ...s };
      const { harness: _h, harnessVersion: _v, agents: _a, ...rest } = configFor(id);
      expect(zforgeConfigSchema.safeParse({ ...rest, agents: [entry] }).success).toBe(true);
      const a = adapter.ciAuth(entry);
      const refs = Object.entries(a.env).filter(([, v]) => v.includes('secrets.'));
      if (a.secretName === null) {
        expect(refs).toEqual([]);
        expect(a.permissions).toEqual({ 'copilot-requests': 'write' });
      } else {
        expect(refs.map(([, v]) => v)).toEqual([`\${{ secrets.${a.secretName} }}`]);
        expect(a.permissions).toEqual({});
      }
      for (const [name] of refs) expect(secretValuesFrom({ [name]: 'value-of-the-credential' }), name).toEqual(['value-of-the-credential']);
      // The config's own view of the agent secret (used to keep it out of deploy.secrets) agrees with the adapter.
      expect(agentSecretName(entry)).toBe(a.secretName);
      if (adapter.advisor === 'fallback') expect(a.advisor).toBe(false);
    });
  });

  describe('(b) headless', () => {
    const syn = SYNTAX[id]!;
    const prompt = 'do it; rm -rf / "quoted" $(x) `y` \n second line';
    const secretValue = 'conformance-secret-value-0123456789';
    const secretName = adapter.ciAuth(config.agents[0]!).secretName!;
    const old = process.env[secretName];
    const opts = { cwd: '/x', advisorEnabled: true, model: 'm1', allowedBashPrefixes: ['npm test'], allowedShellPrefixes: ['npm test'] };
    let h: ReturnType<HarnessAdapter['headless']>;
    beforeAll(() => {
      process.env[secretName] = secretValue;
      process.env['GH_TOKEN'] = 'ghp_0123456789abcdefghij0123456789';
      h = adapter.headless(prompt, opts);
    });
    afterAll(() => {
      if (old === undefined) delete process.env[secretName];
      else process.env[secretName] = old;
      delete process.env['GH_TOKEN'];
    });

    it('passes the prompt as exactly ONE argv element and nowhere else', () => {
      expect(h.args.filter((a) => a === prompt)).toHaveLength(1);
      expect(h.args.filter((a) => a.includes('rm -rf /'))).toHaveLength(1);
      expect(h.command).toMatch(/^[a-z]+$/);
    });
    it('never places a secret-looking value in args or env', () => {
      const text = JSON.stringify({ args: h.args.filter((a) => a !== prompt), env: h.env });
      expect(text).not.toContain(secretValue);
      expect(text).not.toContain('ghp_0123456789');
      for (const re of SECRET_PATTERNS) expect(text, String(re)).not.toMatch(re);
      expect(Object.keys(h.env)).not.toContain(secretName);
      expect(Object.keys(h.env)).not.toContain('GH_TOKEN');
    });
    it('never emits a blanket-permission flag', () => {
      const flags = h.args.filter((a) => a !== prompt && a.startsWith('-'));
      for (const f of flags) for (const re of FORBIDDEN_FLAGS) expect(f, `${f} matches ${re}`).not.toMatch(re);
      const mode = h.args.indexOf('--permission-mode');
      if (mode >= 0) expect(FORBIDDEN_MODE_VALUES).not.toContain(h.args[mode + 1]);
      // also the single comma-joined rule strings
      expect(rulesOf(id, h.args).allow.join(',')).not.toMatch(/--(bare|yolo|dangerously|allow-all)/);
    });
    it('always denies the shared dangerous commands, in the adapter syntax', () => {
      const deny = rulesOf(id, h.args).deny;
      for (const c of SHARED_DENIED) expect(deny, c).toContain(syn.wrap(c));
      // also without optional inputs
      const bareOpts = { cwd: '/x', advisorEnabled: false };
      const bare = adapter.headless('p', bareOpts);
      const deny2 = rulesOf(id, bare.args).deny;
      for (const c of SHARED_DENIED) expect(deny2, c).toContain(syn.wrap(c));
    });
    it('lets the agents delete a file with a plain git rm, never with -r or -f', () => {
      const { allow, deny } = rulesOf(id, adapter.headless('p', { cwd: '/x', advisorEnabled: false }).args);
      expect(allow).toContain(id === 'copilot' ? 'shell(git rm:*)' : 'Bash(git rm *)');
      for (const d of id === 'copilot' ? ['shell(git rm -r:*)', 'shell(git rm -f:*)'] : ['Bash(git rm -*)', 'Bash(git rm * -*)']) expect(deny).toContain(d);
    });
    it('never allows a blanket git/gh/shell entry', () => {
      for (const o of [opts, { cwd: '/x', advisorEnabled: true }]) {
        const allow = rulesOf(id, adapter.headless('p', o).args).allow;
        for (const r of allow) {
          expect(['*', 'Bash', 'shell', 'Bash(*)', 'shell(*)'], r).not.toContain(r);
          const inner = syn.unwrap(r);
          if (inner === null) continue;
          const cmd = inner.replace(/(:\*|\s\*)$/, '').trim();
          expect(['', '*', 'git', 'gh', 'node', 'npm', 'sh', 'bash'], r).not.toContain(cmd);
          expect(inner, r).not.toMatch(/^\*/);
        }
      }
    });
  });

  describe('(c) renderWorkflow security', () => {
    const text = renderWorkflow(config, adapter, { inlinePrelude: true });
    const wf = parse(text) as Obj;
    const stepsOf = (job: string): Obj[] => wf['jobs'][job].steps;
    const runs = (): { where: string; run: string }[] =>
      Object.entries(wf['jobs'] as Obj).flatMap(([job, j]) =>
        (j.steps as Obj[]).map((s, i) => ({ where: `${job}[${i}]`, run: s['run'] as unknown })).filter((x): x is { where: string; run: string } => typeof x.run === 'string'));
    const walk = (o: unknown, path: string[], visit: (p: string[], v: unknown) => void): void => {
      visit(path, o);
      if (Array.isArray(o)) o.forEach((v, i) => walk(v, [...path, String(i)], visit));
      else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) walk(v, [...path, k], visit);
    };

    it('never uses pull_request_target or workflow_run', () => {
      expect(text).not.toMatch(/pull_request_target|workflow_run/);
      expect(Object.keys(wf['on']).sort()).toEqual(['issue_comment', 'issues', 'pull_request', 'schedule', 'workflow_dispatch']);
    });
    it('has explicit minimal permissions, concurrency and timeouts', () => {
      expect(wf['permissions']).toEqual({ contents: 'write', 'pull-requests': 'write', issues: 'write' });
      expect(wf['jobs']['health']['permissions']).toEqual({ contents: 'read' });
      for (const j of ['run', 'deploy']) expect(wf['jobs'][j]['concurrency']).toEqual({ group: 'zforge/${{ needs.gate.outputs.change }}', 'cancel-in-progress': false, queue: 'max' });
      for (const [name, j] of Object.entries(wf['jobs'] as Obj)) expect(typeof j['timeout-minutes'], name).toBe('number');
    });
    it('has no ${{ expression inside any run block', () => {
      expect(runs().length).toBeGreaterThan(5);
      for (const r of runs()) expect(r.run, r.where).not.toContain('${{');
    });
    it('references the adapter secret ONLY in the env of the harness steps of the run and deploy jobs', () => {
      const hits: string[] = [];
      walk(wf, [], (p, v) => {
        if (typeof v === 'string' && /secrets\./.test(v)) hits.push(p.join('.'));
      });
      const secretName = adapter.ciAuth(config.agents[0]!).secretName!;
      const expected = ['run', 'deploy'].map((j) => `jobs.${j}.steps.${stepsOf(j).findIndex((s) => s['id'] === 'harness')}.env.${secretName}`).sort();
      expect(hits.sort()).toEqual(expected);
      // The run job's step gets an empty credential for a change labelled zforge:local.
      expect(stepsOf('run').find((s) => s['id'] === 'harness')!['env'][secretName]).toBe(`\${{ env.ZFORGE_LOCAL != '1' && secrets.${secretName} || '' }}`);
      expect(stepsOf('deploy').find((s) => s['id'] === 'harness')!['env'][secretName]).toBe(`\${{ secrets.${secretName} }}`);
      // the secret value is never interpolated into a run script
      for (const r of runs()) expect(r.run, r.where).not.toMatch(new RegExp(`secrets\\.${secretName}`));
    });
    it('pins every action through PINNED_ACTIONS', () => {
      const uses: string[] = [];
      walk(wf, [], (p, v) => { if (p[p.length - 1] === 'uses' && typeof v === 'string') uses.push(v); });
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) expect(Object.values(PINNED_ACTIONS), u).toContain(u);
    });
    it('the deploy job needs run and sits in the configured environment', () => {
      expect(wf['jobs']['deploy']['needs']).toEqual(config.deploy.approval === 'label' ? ['gate', 'run'] : ['gate', 'run', 'deploy-check']);
      expect(wf['jobs']['deploy']['environment']).toBe(config.deploy.environment);
      expect(wf['jobs']['deploy']['if']).toContain("needs.run.outputs.stage == 'deploy'");
    });
    it('no workflow step executes the in-tree CLI; the trusted default-branch copy is used', () => {
      for (const r of runs()) {
        // The allow-list entries of each adapter's flag syntax are stripped, and the local command the messages to a
        // member name (node .zforge/zforge.mjs run $ID).
        const stripped = r.run.replace(/(Bash|shell)\(node \.zforge\/zforge\.mjs[^)]*\)/g, '').replace(/node \.zforge\/zforge\.mjs run \$ID\b/g, '');
        expect(stripped, r.where).not.toContain('node .zforge/zforge.mjs');
      }
      expect(stepsOf('run').find((s) => s['id'] === 'config')!['run']).toContain('zforge-trusted.mjs');
      expect(stepsOf('run').find((s) => s['id'] === 'harness')!['run']).toContain('node "$TDIR/zforge-trusted.mjs" "$@"');
    });
    it('the harness step uses the prompt placeholder variable, not an inlined prompt', () => {
      const run = stepsOf('run').find((s) => s['id'] === 'harness')!['run'] as string;
      expect(run).not.toContain(PROMPT_PLACEHOLDER);
      expect(run).toContain('"$ZFORGE_PROMPT"');
    });
    it('every run script passes bash -n', () => {
      const dir = mkdtempSync(join(tmpdir(), 'conf-bash-'));
      try {
        runs().forEach((r, i) => {
          const f = join(dir, `s${i}.sh`);
          writeFileSync(f, r.run);
          const res = spawnSync('bash', ['-n', f], { encoding: 'utf8' });
          expect(res.status, `${r.where}: ${res.stderr}`).toBe(0);
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('(d) parseRun', () => {
    const success: Record<string, string> = {
      'claude-code': readFileSync('test/fixtures/claude-run.json', 'utf8'),
      copilot: '{"type":"session.start"}\n{"type":"result","text":"ok"}\n',
    };
    it('empty stdout is an error', () => {
      expect(adapter.parseRun('').isError).toBe(true);
      expect(adapter.parseRun('\n').isError).toBe(true);
    });
    it('garbage is an error', () => {
      expect(adapter.parseRun('this is not json at all').isError).toBe(true);
      expect(adapter.parseRun('<html>502</html>').isError).toBe(true);
    });
    it('a success fixture is not an error, and keeps the raw text', () => {
      const fx = success[id];
      expect(fx, `add a success fixture for ${id}`).toBeDefined();
      const r = adapter.parseRun(fx!);
      expect(r.isError).toBe(false);
      expect(r.raw).toBe(fx);
    });
    it('costUsd follows costReporting', () => {
      const r = adapter.parseRun(success[id]!);
      if (adapter.costReporting) {
        expect(typeof r.costUsd).toBe('number');
        expect(r.costUsd).toBeGreaterThan(0);
      } else {
        expect(r.costUsd).toBeNull();
      }
    });
    it('an error fixture is an error', () => {
      const bad: Record<string, string> = {
        'claude-code': readFileSync('test/fixtures/claude-run-real-error.json', 'utf8'),
        copilot: '{"type":"error","message":"boom"}\n',
      };
      expect(adapter.parseRun(bad[id]!).isError).toBe(true);
    });
  });
});

describe('(e) install flow per implemented harness', () => {
  let tmp: string;
  let cli: string;
  let registry: string;
  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), 'zforge-conformance-'));
    cli = join(tmp, 'zforge.mjs');
    const r = spawnSync(process.execPath, ['scripts/bundle.mjs', cli], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`bundle failed: ${r.stderr}`);
    registry = freshRegistry(tmp);
  }, 120_000);
  afterAll(() => rmSync(tmp, { recursive: true, force: true }));

  it.each(IMPLEMENTED_HARNESSES)('%s: installs, pins, is idempotent, keeps zforge.yaml, writes the blocks', (id) => {
    const d = mkdtempSync(join(tmp, `${id}-`));
    execFileSync('git', ['init', '-q', d]);
    const opts = { target: d, harness: id, client: 'acme', cliPath: cli, registryPath: registry, owner: '@acme/security' };
    const yamlPath = join(d, 'zforge.yaml');
    const r1 = installZforge(opts);
    expect(r1.written).toContain('zforge.yaml');
    if (id === 'copilot') {
      // copilot ships an unpinned placeholder; the consultant pins a real semver, then re-installs to re-render the workflow
      writeFileSync(yamlPath, readFileSync(yamlPath, 'utf8').replace('"TODO-pin-the-version"', '"1.2.3"'));
    }
    installZforge(opts);
    const yamlBytes = readFileSync(yamlPath, 'utf8');
    const r3 = installZforge(opts);
    expect(r3.written).toEqual([]);
    expect(r3.skipped).toEqual([]);
    expect(readFileSync(yamlPath, 'utf8')).toBe(yamlBytes);
    expect(yamlBytes).toContain(`harness: ${id}`);
    const wf = parse(readFileSync(join(d, '.github/workflows/zforge.yml'), 'utf8')) as Obj;
    expect(wf['name']).toBe('zforge');
    const agents = readFileSync(join(d, 'AGENTS.md'), 'utf8');
    expect(agents).toContain('<!-- BEGIN zforge -->');
    expect(agents).toContain('<!-- END zforge -->');
    expect(agents.split('<!-- BEGIN zforge -->')).toHaveLength(2);
    const co = readFileSync(join(d, '.github/CODEOWNERS'), 'utf8');
    expect(co).toContain('# BEGIN zforge');
    expect(co).toContain('# END zforge');
    for (const p of PROTECTED_OWNED_PATHS) expect(co, p).toContain(`${p} @acme/security`);
  });
});

describe('(f) the PROTECTED path list is one list', () => {
  const norm = (p: string): string => p.replace(/^\/+/, '').replace(/\/+$/, '');
  const script = (): string[] => {
    const m = /\nPROTECTED=\(([^)]*)\)/.exec(runHarnessScript('cmd'));
    expect(m, 'PROTECTED=(...) not found in the harness script').not.toBeNull();
    return m![1]!.trim().split(/\s+/).map((t) => norm(t.replace(/^'|'$/g, '')));
  };
  const docs = (): string[] => {
    const md = readFileSync('docs/workflow.md', 'utf8');
    const start = md.indexOf('3. Protected-path identity:');
    const end = md.indexOf('Instruction files are policy', start);
    expect(start, 'layer 3 not found in docs/workflow.md').toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return [...md.slice(start, end).matchAll(/`([^`]+)`/g)].map((m) => norm(m[1]!));
  };
  const sorted = (a: string[]): string[] => [...new Set(a)].sort();

  it('the workflow script and the installer CODEOWNERS list are identical', () => {
    expect(sorted([...PROTECTED_OWNED_PATHS].map(norm))).toEqual(sorted(script()));
  });
  it('PROTECTED_PATHS (the local run) is the installer list without slashes, in the same order, and equals the script list', () => {
    expect([...PROTECTED_PATHS]).toEqual([...PROTECTED_OWNED_PATHS].map(norm));
    expect(sorted([...PROTECTED_PATHS])).toEqual(sorted(script()));
  });
  it('docs/workflow.md layer 3 lists exactly the same paths', () => {
    expect(sorted(docs())).toEqual(sorted(script()));
  });
  it('OpenCode configuration stays protected in the script, the installer and the docs (a local OpenCode reads it)', () => {
    for (const p of ['.opencode', 'opencode.json', 'opencode.jsonc']) {
      expect(script(), `script ${p}`).toContain(p);
      expect([...PROTECTED_OWNED_PATHS].map(norm), `installer ${p}`).toContain(p);
      expect(docs(), `docs ${p}`).toContain(p);
    }
  });
  it('zforge-packs (the client packs the install resolves) is protected in the script, the installer, the local run and the docs', () => {
    expect(script()).toContain('zforge-packs');
    expect([...PROTECTED_OWNED_PATHS]).toContain('/zforge-packs/');
    expect([...PROTECTED_PATHS]).toContain('zforge-packs');
    expect(docs()).toContain('zforge-packs');
  });
  it('the scripts, Renovate, zizmor and actionlint files of .github are protected, and only they', () => {
    const paths = ['.github/scripts', '.github/renovate.json', '.github/renovate.json5', 'renovate.json', 'renovate.json5', '.renovaterc', '.renovaterc.json',
      '.github/zizmor.yml', '.github/zizmor.yaml', 'zizmor.yml', 'zizmor.yaml', '.github/actionlint.yml', '.github/actionlint.yaml'];
    const m = /\nPROTECTED_RE=\$'(.*)'\n/.exec(runHarnessScript('cmd'))!;
    const re = new RegExp(m[1]!.replace(/\\\\/g, '\\').replace('\\t', '\t'));
    for (const p of paths) {
      expect(script(), `script ${p}`).toContain(p);
      expect([...PROTECTED_PATHS], `local ${p}`).toContain(p);
      expect(docs(), `docs ${p}`).toContain(p);
      expect(re.test(`100644 blob abc\t${p === '.github/scripts' ? `${p}/a.sh` : p}`), `regex ${p}`).toBe(true);
    }
    for (const p of ['src/.github-scripts.ts', 'my-renovate.json', '.github/scripts-old/a.sh', 'src/renovate.json', 'renovate.json.bak']) {
      expect(re.test(`100644 blob abc\t${p}`), p).toBe(false);
    }
  });
  it('the script list has no duplicates', () => {
    expect(script().length).toBe(new Set(script()).size);
  });
});

describe('(g) skills never instruct a command an adapter denies (deadlock guard)', () => {
  /** Deny entries reduced to plain command prefixes; entries with a mid-pattern `*` cannot be a plain prefix and are skipped. */
  function denyPrefixes(id: Harness): string[] {
    const syn = SYNTAX[id]!;
    const adapter = getAdapter(id);
    const o = { cwd: '/x', advisorEnabled: true };
    const deny = rulesOf(id, adapter.headless('p', o).args).deny;
    return deny
      .map((r) => syn.unwrap(r))
      .filter((x): x is string => x !== null)
      .map((x) => x.replace(/(:\*|\s\*)$/, '').trim())
      .filter((x) => x !== '' && !x.includes('*'));
  }
  /**
   * Commands a skill instructs. Scans backticked spans AND fenced code blocks. Exempt: text inside a `## Never` section,
   * and ONLY the single backticked span that DIRECTLY follows a prohibition word (never, must not, do not, don't),
   * optionally after one verb (run, use, call, execute, invoke, type): "Never run `git reset`" is exempt, "do not forget
   * to run `git reset`" is not. Compound commands are split on `&&`, `||`, `;` and `|`; `git -C <dir> <sub>` is
   * normalised to `git <sub>`.
   */
  function instructed(md: string): string[] {
    const out: string[] = [];
    let inNever = false;
    let inFence = false;
    const PROHIBITED_SPAN = /\b(?:never|must not|do not|don't)\s+(?:(?:run|use|call|execute|invoke|type)\s+)?$/i;
    const add = (cmd: string): void => {
      for (const part of cmd.split(/&&|\|\||;|\|/)) {
        const c = part.trim().replace(/^git\s+-C\s+\S+\s+/, 'git ');
        if (c !== '') out.push(c);
      }
    };
    for (const line of md.split('\n')) {
      if (/^\s*```/.test(line)) {
        inFence = !inFence;
        continue;
      }
      if (inFence) {
        if (!inNever) add(line);
        continue;
      }
      if (/^#{1,6}\s/.test(line)) inNever = /^#{1,6}\s+Never\b/.test(line);
      if (inNever) continue;
      for (const m of line.matchAll(/`([^`]+)`/g)) {
        if (PROHIBITED_SPAN.test(line.slice(0, m.index))) continue;
        add(m[1]!);
      }
    }
    return out;
  }
  const denies = (cmd: string, prefix: string): boolean => cmd === prefix || cmd.startsWith(`${prefix} `);

  it('the scanner finds commands and denies (self-check)', () => {
    const cmds = SKILLS.flatMap((s) => instructed(readFileSync(join(CORE, 'skills', s, 'SKILL.md'), 'utf8')));
    expect(cmds.some((c) => c.startsWith('git commit'))).toBe(true);
    expect(cmds.some((c) => c.startsWith('node .zforge/zforge.mjs'))).toBe(true);
    expect(instructed('## Never\n- `git reset`\n## Do\n- `git reset --hard`\n- Never run `git config x`')).toEqual(['git reset --hard']);
    for (const id of IMPLEMENTED_HARNESSES) expect(denyPrefixes(id)).toContain('git reset');
  });
  it('the checker exempts only the span a prohibition applies to (C1)', () => {
    const flagged = (md: string): boolean => {
      const prefixes = denyPrefixes('claude-code');
      return instructed(md).some((c) => prefixes.some((p) => denies(c, p)));
    };
    expect(flagged('do not forget to run `git reset`')).toBe(true);
    expect(flagged('Never run `git reset`')).toBe(false);
    expect(flagged('Never `git reset`')).toBe(false);
    expect(flagged('Never run `git status` and then run `git reset`')).toBe(true);
    expect(flagged('run `cd x && git reset --hard`')).toBe(true);
    expect(flagged('run `git status; git config user.name x`')).toBe(true);
    expect(flagged('run `git log | git reset`')).toBe(true);
    expect(flagged('run `git -C . reset --hard`')).toBe(true);
    expect(flagged('Steps:\n```\ngit status\ngit reset --hard\n```')).toBe(true);
    expect(flagged('## Never\n```\ngit reset --hard\n```')).toBe(false);
    expect(flagged('## Never\n- do not forget `git reset`')).toBe(false);
    expect(flagged('run `git status`')).toBe(false);
  });
  it.each(IMPLEMENTED_HARNESSES)('%s: no core skill instructs a denied command', (id) => {
    const prefixes = denyPrefixes(id);
    const bad: string[] = [];
    for (const s of SKILLS) {
      for (const cmd of instructed(readFileSync(join(CORE, 'skills', s, 'SKILL.md'), 'utf8'))) {
        for (const p of prefixes) if (denies(cmd, p)) bad.push(`${s}: \`${cmd}\` is denied by \`${p}\``);
      }
    }
    expect(bad).toEqual([]);
  });
});

describe('core skills keep every file inside the repository', () => {
  // A harness may refuse paths outside the project (OpenCode did, before its support was removed); zforge-work/ is the place.
  it.each(core.skills.map((k) => [k.name, k.content] as const))('%s', (_n, content) => {
    expect(content).not.toMatch(/outside the repository|\$TMPDIR/);
  });
});

describe('local mode', () => {
  it.each(IMPLEMENTED_HARNESSES)('%s local mode denies push and carries no credential', (id) => {
    const h = getAdapter(id).headless('P', { cwd: '.', advisorEnabled: false, local: true });
    const text = JSON.stringify([h.args, h.env]);
    expect(text).not.toContain('git push origin HEAD');
    expect(text).toMatch(/git push/); // present only as a deny
    expect(Object.keys(h.env)).not.toEqual(expect.arrayContaining(['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENROUTER_API_KEY']));
    expect(h.args.join(' ')).not.toContain('--secret-env-vars');
  });
  /** The allow and deny rules of a headless run, as text, per harness. */
  const rules = (id: (typeof IMPLEMENTED_HARNESSES)[number], local: boolean): { allow: string[]; deny: string[] } => {
    const h = getAdapter(id).headless('P', { cwd: '.', advisorEnabled: false, local });
    const flag = (f: string): string[] => (h.args.includes(f) ? h.args[h.args.indexOf(f) + 1]!.split(',') : []);
    if (id === 'claude-code') return { allow: flag('--allowedTools'), deny: flag('--disallowedTools') };
    return { allow: flag('--allow-tool'), deny: flag('--deny-tool') };
  };
  const GH_DENY: Record<string, string[]> = { 'claude-code': ['Bash(gh *)'], copilot: ['shell(gh:*)'] };
  it.each(IMPLEMENTED_HARNESSES)('%s local mode allows no gh command and denies every one', (id) => {
    const r = rules(id, true);
    expect(r.allow.filter((a) => /\bgh /.test(a) || /\(gh[ :]/.test(a))).toEqual([]);
    for (const d of GH_DENY[id]!) expect(r.deny).toContain(d);
  });
  it('CI mode still allows the gh calls the skills make (claude-code, copilot)', () => {
    expect(rules('claude-code', false).allow).toContain('Bash(gh pr view *)');
    expect(rules('copilot', false).allow).toContain('shell(gh pr view:*)');
    // Comments go through zforge-work/say.md and trusted code.
    expect(rules('claude-code', false).allow).not.toContain('Bash(gh pr comment *)');
    expect(rules('copilot', false).allow).not.toContain('shell(gh pr comment:*)');
    expect(rules('claude-code', false).deny).not.toContain('Bash(gh *)');
    expect(rules('copilot', false).deny).not.toContain('shell(gh:*)');
  });
  it('AGENTS.md tells a local run not to run gh', () => {
    expect(core.agentsMd).toContain('In a local run zforge reads GitHub for you; do not run gh.');
  });
  it.each(IMPLEMENTED_HARNESSES)('%s CI mode is unchanged by the local option', (id) => {
    const a = getAdapter(id);
    expect(a.headless('P', { cwd: '.', advisorEnabled: true, local: false })).toEqual(a.headless('P', { cwd: '.', advisorEnabled: true }));
  });
  it('local mode drops secretEnvVars', () => {
    const h = getAdapter('copilot').headless('P', { cwd: '.', advisorEnabled: false, local: true, secretEnvVars: ['FOO_KEY'] });
    expect(h.args.join(' ')).not.toContain('FOO_KEY');
  });
  it('skills tell a local run not to push and verify to record pre-deploy', () => {
    const get = (n: string) => core.skills.find((s) => s.name === n)!.content;
    expect(core.agentsMd).toContain('In a local run (the prompt says "Local run") never push: zforge pushes for you.');
    expect(get('zforge-build')).toContain('`git push origin HEAD`, write a summary');
    expect(get('zforge-build')).toContain(' In a local run, skip this step.');
    expect(get('zforge-verify')).toContain('9. Also do the pre-deploy review and record it, so that nothing is committed between the human approval and the deploy: `node .zforge/zforge.mjs checkpoint record --change <id> --id pre-deploy --source <advisor|reviewer-subagent> --summary "<verdict and why>"`.');
    expect(get('zforge-verify')).toContain('Deploy then needs no agent.');
  });
});

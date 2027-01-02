import { readFileSync } from 'node:fs';
import { OPENCODE_REMOVED, type AuthKind, type Harness } from '../config/schema.js';
import { installZforge } from '../install/install.js';
import { UsageError, parse, required } from './context.js';

const AUTH_KINDS = ['anthropic-key', 'claude-licence', 'openrouter-key', 'copilot-licence', 'copilot-org', 'openai-compatible'] as const satisfies readonly AuthKind[];

export async function installCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    harness: { type: 'string' }, auth: { type: 'string' }, model: { type: 'string' }, target: { type: 'string' }, client: { type: 'string' }, owner: { type: 'string' },
    cli: { type: 'string' }, 'default-branch': { type: 'string' }, force: { type: 'boolean' },
    registry: { type: 'string' }, pins: { type: 'string' }, core: { type: 'string' },
  });
  const str = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
  const harness = str('harness');
  if (harness === 'opencode') throw new UsageError(OPENCODE_REMOVED);
  if (harness !== undefined && harness !== 'claude-code' && harness !== 'copilot' && harness !== 'cursor') {
    throw new UsageError('--harness must be claude-code, copilot or cursor');
  }
  const auth = str('auth');
  if (auth !== undefined && !(AUTH_KINDS as readonly string[]).includes(auth)) {
    throw new UsageError(`--auth must be one of ${AUTH_KINDS.join(', ')}`);
  }
  let pins: Record<string, string> | 'shipped' | undefined;
  if (str('pins') === 'shipped') pins = 'shipped';
  else if (str('pins') !== undefined) {
    let j: unknown;
    try {
      j = JSON.parse(readFileSync(str('pins')!, 'utf8'));
    } catch (e) {
      throw new Error(`cannot read --pins file: ${(e as Error).message}`);
    }
    if (typeof j !== 'object' || j === null || Array.isArray(j) || Object.values(j).some((x) => typeof x !== 'string')) {
      throw new Error('--pins file must be a JSON object mapping action@tag to a commit SHA');
    }
    pins = j as Record<string, string>;
  }
  const r = installZforge({
    target: required(v, 'target'),
    ...(harness === undefined ? {} : { harness: harness as Harness }), ...(str('client') === undefined ? {} : { client: str('client')! }),
    ...(auth === undefined ? {} : { auth: auth as AuthKind }), ...(str('model') === undefined ? {} : { model: str('model')! }),
    coreDir: str('core'), cliPath: str('cli'), owner: str('owner'), defaultBranch: str('default-branch'),
    force: v['force'] === true, registryPath: str('registry'), ...(pins ? { pins } : {}),
  });
  for (const p of r.written) process.stdout.write(`written ${p}\n`);
  for (const p of r.removed) process.stdout.write(`removed ${p}\n`);
  for (const p of r.unchanged) process.stdout.write(`unchanged ${p}\n`);
  for (const p of r.skipped) process.stdout.write(`skipped ${p}\n`);
  for (const w of r.warnings) process.stderr.write(`warning: ${w}\n`);
  for (const x of r.suggestions) {
    process.stdout.write(`suggest: ${x.setting}: ${x.why}\n`);
    for (const line of x.yaml?.trimEnd().split('\n') ?? []) process.stdout.write(`suggest:   ${line}\n`);
  }
  for (const n of r.next) process.stdout.write(`next: ${n}\n`);
  return 0;
}

/** The key scan of a local run: the program in zforge's own folder on the computer, and the look before the push. */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { scrubSecrets } from '../evidence/scrub.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { scanKeys, type KeyFinding } from '../scan/keys.js';
import { BETTERLEAKS_VERSION, ensureBetterleaks, type ToolResult } from '../scan/tool.js';
import { cleanLine } from './progress.js';

export type InstallScan = (o: { dir: string; fetchImpl?: typeof fetch }) => Promise<ToolResult>;
export type KeyScanProgram = { program: string } | { why: string };

export const toolsDir = (env: NodeJS.ProcessEnv): string => join(env['XDG_STATE_HOME'] || join(env['HOME'] || homedir(), '.local', 'state'), 'zforge', 'tools');

export async function scanProgram(env: NodeJS.ProcessEnv, out: (line: string) => void, install: InstallScan = ensureBetterleaks): Promise<KeyScanProgram> {
  const dir = toolsDir(env);
  let told = false;
  const fetchImpl: typeof fetch = (...args) => {
    if (!told) out(`Downloading Betterleaks ${BETTERLEAKS_VERSION}, which looks for keys, into ${dir} (once).`);
    told = true;
    return fetch(...args);
  };
  try {
    const r = await install({ dir, fetchImpl });
    return r.ok ? { program: r.path } : { why: r.detail };
  } catch (e) {
    return { why: cleanLine((e as Error).message) ?? 'it could not be installed' };
  }
}

const LISTED = 10;

function listed(findings: KeyFinding[], env: NodeJS.ProcessEnv): string[] {
  const secrets = secretValuesFrom(env);
  const lines = findings.slice(0, LISTED).map((k) => {
    const where = k.file === null ? 'a commit message' : `${JSON.stringify(cleanLine(scrubSecrets(k.file, secrets)) ?? '?')}, line ${k.line}`;
    return `- ${where}: ${k.title} (${k.kind}), commit ${k.commit.slice(0, 7)}`;
  });
  return findings.length > LISTED ? [...lines, `- and ${findings.length - LISTED} more`] : lines;
}

/** Null: push. Else why nothing is pushed. With `warn` the findings are only listed. */
export async function lookBeforePush(o: {
  scanner: KeyScanProgram; mode: 'stop' | 'warn'; gitDir: string; base: string; tip: string; env: NodeJS.ProcessEnv;
  ask: (question: string) => Promise<string | undefined>; out: (line: string) => void;
}): Promise<string | null> {
  const unscanned = (why: string): null => {
    o.out(`The commits were not scanned for keys on this computer (${why}); GitHub scans them after the push.`);
    return null;
  };
  if ('why' in o.scanner) return unscanned(o.scanner.why);
  const r = await scanKeys({ program: o.scanner.program, gitDir: o.gitDir, base: o.base, tip: o.tip });
  if (!r.ok) return unscanned(r.detail);
  const found = r.findings.filter((k) => k.confidence !== 'low');
  if (found.length === 0) return null;
  o.out(['zforge found a key or password in the commits of this run:', ...listed(found, o.env)].join('\n'));
  if (o.mode === 'warn') return null;
  o.out('Yes: nothing is pushed. No: it is pushed, and GitHub holds the change until a person allows it.');
  // Only a clear no pushes: no answer, no terminal and Ctrl-C count as a real key.
  const answer = await o.ask('Is this a real key? [Y/n] ').catch(() => undefined);
  if (answer !== undefined && /^n(o)?$/i.test(answer.trim())) {
    const ids = found.slice(0, LISTED).map((k) => `\`/zforge allow ${k.id} <reason>\``).join(', ');
    o.out(`Pushing as you said. GitHub will hold the change until someone comments ${ids}.`);
    return null;
  }
  const noTerminal = answer === undefined ? ' If it is no real key, run zforge run in a terminal and answer n.' : '';
  return `Nothing was pushed: the commits of this run hold a key or password. If it is real and was used anywhere else, replace it at its provider.${noTerminal}`;
}

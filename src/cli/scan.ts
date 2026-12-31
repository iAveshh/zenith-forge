import { ensureBetterleaks } from '../scan/tool.js';
import { parse, required } from './context.js';

/** `zforge scan install --dir <dir>`: puts the pinned Betterleaks program into `dir` and prints its path. */
export async function scanInstall(argv: string[]): Promise<number> {
  const result = await ensureBetterleaks({ dir: required(parse(argv, { dir: { type: 'string' } }), 'dir') });
  if (!result.ok) {
    process.stderr.write(`Betterleaks was not installed (${result.why}): ${result.detail}\n`);
    return 1;
  }
  process.stdout.write(`${result.path}\n`);
  return 0;
}

import type { ZforgeConfig } from '../config/schema.js';

/** Characters that make a stack command more than a plain command line; refused at render time. */
const SHELL_META = /[;|&$`<>()*,\n\r]/;

/**
 * The stack commands (test, build, install, lint, types) the agent may run to iterate, as allow-list prefixes. Each must be a
 * plain command line: shell metacharacters are refused with a clear error, because an allow rule built from them
 * could admit arbitrary commands.
 */
export function stackCommandPrefixes(config: ZforgeConfig): string[] {
  const named: [string, string | undefined][] = [
    ['stack.testCommand', config.stack.testCommand],
    ['stack.buildCommand', config.stack.buildCommand],
    ['stack.installCommand', config.stack.installCommand],
    ['stack.lintCommand', config.stack.lintCommand],
    ['stack.typeCommand', config.stack.typeCommand],
  ];
  const out: string[] = [];
  for (const [name, cmd] of named) {
    if (cmd === undefined) continue;
    if (SHELL_META.test(cmd) || cmd.trim() === '') {
      throw new Error(`${name} ${JSON.stringify(cmd)} must be a plain command without shell metacharacters (; | & $ \` < > ( ) * , newline); put complex logic in a package script`);
    }
    const c = cmd.trim().replace(/\s+/g, ' ');
    if (!out.includes(c)) out.push(c);
  }
  return out;
}

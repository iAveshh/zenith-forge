/**
 * What zforge says when a run stopped at a usage limit of the account
 * (docs/superpowers/specs/2026-12-24-usage-limit-stops-design.md). Only the name and the reset time come from the
 * harness's output, and the adapter takes them only when they match a strict pattern.
 */
import { stopText } from '../github/layout.js';
import type { UsageLimit } from './types.js';

interface Limited { limit: UsageLimit; licence: boolean }

const reached = ({ limit, licence }: Limited): string => `the Claude ${licence ? 'licence' : 'account'} reached its ${limit.name ?? 'usage'} limit`;
/** "at" before a time, "on" before a date. */
const when = (resets: string): string => `${/^[0-9]/.test(resets) ? 'at' : 'on'} ${resets}`;

/** One line, for the log and the terminal. */
export function limitLine(o: Limited): string {
  return `${reached(o)}${o.limit.resets === null ? '' : `, which resets ${when(o.limit.resets)}`}. The limit is what stopped it, not this change`;
}

/** The comment of the workflow; `pr` null: before the pull request exists it goes on the ticket. */
export function limitComment(o: Limited & { stage: string; pr: number | null; runId: string; runUrl: string; counted?: boolean }): string {
  const after = o.limit.resets === null ? 'Claude Code gave no reset time. When the limit has reset,' : `The limit resets ${when(o.limit.resets)}. After that,`;
  const next = o.pr === null ? 'remove the label `zforge` from this ticket and add it again' : 'comment `/zforge` and zforge goes on from where it paused';
  return `<!-- zforge:usage-limit ${o.runId} -->\n${stopText({
    why: reached(o),
    todo: `${after} ${next}. A run started earlier stops again.`,
    more: `The limit is what stopped it, not this change. It paused at zforge's step \`${o.stage}\`.\n\n${o.counted === true ? '' : 'This stop is not counted: it uses up no fix round and no redraft. '}[Open the run](${o.runUrl})`,
  })}`;
}

/** The security scan's numbers on the pull request: a row of the table "Is it safe?" and the block right below it. */
import { scrubSecrets } from '../evidence/scrub.js';
import type { ZforgeConfig } from '../config/schema.js';
import { literal, plain } from '../github/layout.js';
import { sliceSafe, unmention } from '../github/safe-text.js';
import type { ScanRecord } from './record.js';

const LISTED = 10;
/** So that ten entries stay far below GitHub's limit on a description, however they are escaped. */
const TEXT_MAX = 150;
const HEAD = '| | Found | Repaired by the agent | Allowed by a person | Open | Warnings |\n|---|---|---|---|---|---|';

type Key = ScanRecord['keys'][number];

function entry(k: Key, secrets: string[]): string {
  const safe = (s: string): string => unmention(sliceSafe(scrubSecrets(s, secrets), TEXT_MAX));
  const where = k.file === null ? 'a commit message' : `${literal(safe(k.file))}${k.line === null ? '' : ` line ${k.line}`}`;
  const what = `${plain(safe(k.title))}, ${where}`;
  if (k.allowed !== undefined) return `- \`${k.id}\` ${what}: allowed by ${literal(safe(k.allowed.by))}, "${plain(safe(k.allowed.reason))}"`;
  if (k.confidence === 'low') return `- Warning: ${what}`;
  return `- \`${k.id}\` ${what}: open${k.inTip || k.file === null ? '' : ' (taken out of the file, still in the history)'}`;
}

/**
 * `why`: why there is no result of this state (then `record` may be an older one). An agent that takes a key out of the
 * file repairs nothing, since a person must replace it: "Repaired by the agent" is 0 for keys.
 */
export function scanSection(record: ScanRecord | null, config: ZforgeConfig, o: { secrets: string[]; why?: string }): { row: [string, string]; block: string } {
  const row = (value: string): [string, string] => ['Security scan', value];
  const mode = config.securityScan.secrets;
  if (mode === 'off') return { row: row('off'), block: '' };

  const keys = record?.keys ?? [];
  const stops = keys.filter((k) => k.confidence !== 'low');
  const open = stops.filter((k) => k.state === 'open');
  const allowed = stops.filter((k) => k.state === 'allowed');
  const low = keys.filter((k) => k.confidence === 'low');
  const listed = [...open, ...allowed, ...low];
  const hidden = Math.max(0, listed.length - LISTED) + (record?.more ?? 0);
  const list = [...listed.slice(0, LISTED).map((k) => entry(k, o.secrets)), ...(hidden > 0 ? [`- and ${hidden} more`] : [])].join('\n');

  if (record === null && o.why === undefined) return { row: row('not run yet'), block: '**Security scan** · not run yet' };
  const why = o.why ?? record!.failed;
  if (why !== null) {
    const reason = `Reason: ${plain(sliceSafe(scrubSecrets(why, o.secrets), 300))}`;
    return { row: row('gave no result'), block: ['**Security scan** · gave no result', reason, ...(list === '' ? [] : [list])].join('\n\n') };
  }
  const r = record!;
  const serious = r.moreSerious ?? 0;
  const openCount = open.length + serious;
  const result = `${openCount === 0 ? 'nothing open' : `${openCount} open`}${mode === 'warn' ? ' (warn only)' : ''}`;
  const warnings = low.filter((k) => k.state === 'open').length + (r.more ?? 0) - serious;
  const numbers = `${HEAD}\n| Leaked keys | ${stops.length + serious} | 0 | ${allowed.length} | **${openCount}** | ${warnings} |`;
  return {
    row: row(result),
    block: [`**Security scan** · ${r.commits} ${r.commits === 1 ? 'commit' : 'commits'} checked · ${result}`, numbers, ...(list === '' ? [] : [list])].join('\n\n'),
  };
}

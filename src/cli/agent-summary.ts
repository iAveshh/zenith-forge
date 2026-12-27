/**
 * `zforge agent-summary --from <file> --out <file>` (trusted, workflow only): the agent's say.md, which it wrote in its
 * own folder, as the comment zforge posts for it. The text is the agent's and so untrusted: secrets are blanked, it is
 * cut to a length, and no HTML comment, mention or closing keyword in it does anything, so it can never read as one of
 * zforge's own records. An empty file gives an empty output.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { secretValuesFrom } from '../evidence/secrets.js';
import { scrubSecrets } from '../evidence/scrub.js';
import { signed } from '../github/signature.js';
import { parse, required } from './context.js';
import { defang, sliceSafe, unmention } from './pr-body.js';

export const AGENT_SUMMARY_CAP = 10_000;

export function agentSummaryText(raw: string, secrets: string[]): string {
  const all = scrubSecrets(raw, secrets).trim();
  if (all === '') return '';
  const cut = sliceSafe(all, AGENT_SUMMARY_CAP);
  // Defanged text grows (`<` becomes `&lt;`), so it is cut again.
  const safe = sliceSafe(unmention(defang(cut)), AGENT_SUMMARY_CAP);
  const note = cut.length < all.length || safe.length === AGENT_SUMMARY_CAP ? '\n\n(cut to keep this comment short)' : '';
  return signed(`**Agent summary.** These are the agent's own words. zforge did not check them.\n\n${safe}${note}`);
}

export async function agentSummaryCmd(argv: string[]): Promise<number> {
  const v = parse(argv, { from: { type: 'string' }, out: { type: 'string' } });
  writeFileSync(required(v, 'out'), agentSummaryText(readFileSync(required(v, 'from'), 'utf8'), secretValuesFrom()), { flag: 'wx', mode: 0o600 });
  return 0;
}

/**
 * `.github/workflows/zforge-alerts.yml`, written only with `alerts` (spec
 * docs/superpowers/specs/2027-01-02-alert-tickets-design.md). A file of its own, so that it cannot touch the queue, the
 * rights or the size of zforge.yml. It runs no agent, no model and no code of the project: only the trusted CLI of the
 * default branch. As in script.ts, no GitHub expression stands in a `run:` body.
 */
import { stringify } from 'yaml';
import { ALERTS_ENVIRONMENT, ALERTS_SECRET, type ZforgeConfig } from '../config/schema.js';
import { STEP_SHELL } from './script.js';
import { PINNED_ACTIONS, validatePins } from './workflow.js';

export const ALERTS_WORKFLOW = '.github/workflows/zforge-alerts.yml';

// github.ref_name is the default branch on a schedule, should the event name no repository.
const DEFAULT_BRANCH = '${{ github.event.repository.default_branch || github.ref_name }}';

// Away from the full hour, when GitHub starts schedules late or not at all.
const CRONS = { 15: '2,17,32,47 * * * *', 30: '17,47 * * * *', 60: '17 * * * *', 360: '17 */6 * * *', 1440: '17 5 * * *' } as const;

const TOOL = 'node "$RUNNER_TEMP/zforge-trusted.mjs"';
const FLAGS = '--repo "$GITHUB_REPOSITORY" --config "$RUNNER_TEMP/zforge.yaml" --root "$GITHUB_WORKSPACE"';

const CONFIG = `set -euo pipefail
git show "origin/$DEFAULT_BRANCH:zforge.yaml" > "$RUNNER_TEMP/zforge.yaml"
git show "origin/$DEFAULT_BRANCH:.zforge/zforge.mjs" > "$RUNNER_TEMP/zforge-trusted.mjs"
`;

// A failed read and a public repository exit 1, and the write job needs what fetch handed over all the same.
const FETCH = `set -euo pipefail
OUT="$RUNNER_TEMP/zforge-alerts.json"
rc=0
${TOOL} alerts fetch ${FLAGS} --out "$OUT" || rc=$?
if [ -f "$OUT" ]; then
  printf 'handover=%s\\n' "$(cat -- "$OUT")" >> "$GITHUB_OUTPUT"
  if grep -qF '"write":true' "$OUT"; then echo "write=true"; else echo "write=false"; fi >> "$GITHUB_OUTPUT"
fi
exit "$rc"
`;

// The records come through env: text of another job never becomes part of a script.
const WRITE = `set -euo pipefail
printf '%s' "$HANDOVER" | ${TOOL} alerts write ${FLAGS} --in - --fetch-result "$FETCH_RESULT"
`;

type Step = Record<string, unknown>;

export function renderAlertsWorkflow(config: ZforgeConfig, o: { pins?: Record<string, string> | undefined } = {}): string {
  const alerts = config.alerts;
  if (alerts === undefined) throw new Error('the alerts workflow needs `alerts` in zforge.yaml');
  const pins = o.pins ?? {};
  validatePins(pins);
  const pinned = (ref: string): string => (pins[ref] === undefined ? ref : `${ref.slice(0, ref.indexOf('@'))}@${pins[ref]}`);
  const shell = (step: Step): Step => ({ ...step, shell: STEP_SHELL });
  // A function, so that no object is shared in the document (the YAML writer would emit an anchor and alias).
  const prepare = (): Step[] => [
    // The default branch also for a run by hand from another one; full history and tags, to find releases.
    { uses: pinned(PINNED_ACTIONS['actions/checkout']), with: { ref: DEFAULT_BRANCH, 'fetch-depth': 0, 'persist-credentials': false } },
    { uses: pinned(PINNED_ACTIONS['actions/setup-node']), with: { 'node-version': 22, 'package-manager-cache': false } },
    shell({ id: 'config', name: 'Take zforge.yaml and zforge from the default branch', env: { DEFAULT_BRANCH }, run: CONFIG }),
  ];
  return stringify({
    name: 'zforge alerts',
    on: { schedule: [{ cron: CRONS[alerts.everyMinutes] }], workflow_dispatch: {} },
    concurrency: { group: 'zforge-alerts', 'cancel-in-progress': false },
    permissions: {},
    jobs: {
      // Not `fetch` and `write`: zforge's job names are refused as a project's required checks.
      'alerts-fetch': {
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 10,
        environment: ALERTS_ENVIRONMENT,
        permissions: { contents: 'read', issues: 'read', 'pull-requests': 'read' },
        outputs: { handover: '${{ steps.fetch.outputs.handover }}', write: '${{ steps.fetch.outputs.write }}' },
        steps: [...prepare(), shell({
          id: 'fetch', name: 'Read the alerts',
          env: { [ALERTS_SECRET]: `\${{ secrets.${ALERTS_SECRET} }}`, GH_TOKEN: '${{ github.token }}' },
          run: FETCH,
        })],
      },
      'alerts-write': {
        needs: 'alerts-fetch',
        // Also after a failed read, which is counted and in the end told.
        if: "always() && (needs.alerts-fetch.result != 'success' || needs.alerts-fetch.outputs.write == 'true')",
        'runs-on': 'ubuntu-latest',
        'timeout-minutes': 5,
        permissions: { contents: 'read', issues: 'write', 'pull-requests': 'read' },
        steps: [...prepare(), shell({
          id: 'write', name: 'Write the tickets',
          env: { HANDOVER: '${{ needs.alerts-fetch.outputs.handover }}', FETCH_RESULT: '${{ needs.alerts-fetch.result }}', GH_TOKEN: '${{ github.token }}' },
          run: WRITE,
        })],
      },
    },
  }, { lineWidth: 0 });
}

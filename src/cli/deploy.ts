import { CommandDeployAdapter } from '../deploy/command.js';
import { writeEvidence } from '../evidence/folder.js';
import { secretValuesFrom } from '../evidence/secrets.js';
import { verifyEvidence } from '../evidence/verify.js';
import { requiredGates } from '../gates/gates.js';
import { roadFromEnv } from '../road/road.js';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { missingBefore } from './checkpoints-shared.js';
import { Blocked, COMMON_OPTS, config, folderFor, parse, tierFromMeta, UsageError } from './context.js';

export async function deployCmd(argv: string[]): Promise<number> {
  const v = parse(argv, {
    ...COMMON_OPTS,
    environment: { type: 'string' },
    commit: { type: 'string' },
    'check-only': { type: 'boolean' },
    checked: { type: 'boolean' },
  });
  if (v['check-only'] === true && v['checked'] === true) throw new UsageError('--check-only and --checked are exclusive');
  // Only the deploy job's trusted step sets this; the agent's allow list never includes `deploy` either.
  if (process.env['ZFORGE_DEPLOY_ALLOWED'] !== '1') {
    const m = 'deploy refused: ZFORGE_DEPLOY_ALLOWED=1 is set only by the trusted deploy step of the deploy job';
    throw new Blocked(m, [m]);
  }
  const commit = v['commit'];
  if (commit !== undefined && (typeof commit !== 'string' || !/^[0-9a-f]{40}$/.test(commit))) {
    throw new UsageError('--commit must be a 40-character lowercase hex commit SHA');
  }
  const folder = folderFor(v);
  const cfg = config(v);
  // --checked (trusted deploy step only): the step ran `deploy --check-only` against the real evidence folder first,
  // then HID that folder so the deploy command cannot read branch content there (I-1); --evidence-dir then names a
  // fresh output directory and only deploy.json is written into it. No evidence is read in this mode.
  if (v['checked'] !== true) deployChecks(folder, cfg);
  if (v['check-only'] === true) {
    process.stdout.write('deploy checks passed\n');
    return 0;
  }
  const environment = typeof v['environment'] === 'string' ? v['environment'] : cfg.deploy.environment;
  const record = await new CommandDeployAdapter(cfg.deploy).deploy({ environment, cwd: process.cwd() });
  if (typeof commit === 'string') record.commit = commit;
  writeEvidence(folder, 'deploy.json', JSON.stringify(record, null, 2), [...secretValuesFrom(), ...cfg.deploy.secrets.map((n) => process.env[n] ?? '')]);
  process.stdout.write(`deploy ${record.success ? 'succeeded' : 'failed'} (environment ${environment}, exit ${record.exitCode ?? 'none'}${record.timedOut ? ', timed out' : ''})\n`);
  if (!record.success) process.stderr.write(`deploy failed; see deploy.json\n`);
  return record.success ? 0 : 1;
}

/** Complete evidence (excluding deploy.json), the pre-deploy checkpoint, and no prior successful deploy. */
function deployChecks(folder: ReturnType<typeof folderFor>, cfg: ReturnType<typeof config>): void {
  const tier = tierFromMeta(folder);
  const prior = join(folder.root, 'deploy.json');
  if (existsSync(prior)) {
    let ok = false;
    try {
      ok = (JSON.parse(readFileSync(prior, 'utf8')) as { success?: unknown } | null)?.success === true;
    } catch {
      /* unreadable prior record: treat as not deployed */
    }
    if (ok) {
      const m = 'already deployed; a new deployment needs a new change id';
      throw new Blocked(m, [m]);
    }
  }
  const ev = verifyEvidence(folder, tier, requiredGates(cfg, tier), { exclude: ['deploy.json'], jiraKey: cfg.jira?.projectKey, jiraTickets: cfg.jira?.tickets === true, road: roadFromEnv() });
  const cks = missingBefore('deploy', folder);
  const reasons = [...ev.missing, ...cks.filter((c) => !ev.missing.includes(c))];
  if (reasons.length > 0) throw new Blocked('deploy refused', reasons);
}

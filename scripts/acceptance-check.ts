import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkAcceptance } from '../src/acceptance/check.js';
import { loadConfig } from '../src/config/load.js';

const USAGE = 'usage: node --import tsx scripts/acceptance-check.ts --change <id> [--evidence-dir zforge-evidence] [--config zforge.yaml] [--road short|full]';

function main(): number {
  let v: { change?: string; 'evidence-dir'?: string; config?: string; road?: string };
  try {
    v = parseArgs({ args: process.argv.slice(2), options: { change: { type: 'string' }, 'evidence-dir': { type: 'string' }, config: { type: 'string' }, road: { type: 'string' } }, strict: true, allowPositionals: false }).values;
  } catch (e) {
    console.error(`${(e as Error).message}\n${USAGE}`);
    return 2;
  }
  if (!v.change || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v.change)) {
    console.error(`--change <id> is required and must be a plain id\n${USAGE}`);
    return 2;
  }
  const road = v.road;
  if (road !== undefined && road !== 'short' && road !== 'full') {
    console.error(`--road must be short or full\n${USAGE}`);
    return 2;
  }
  let config;
  try {
    config = loadConfig(v.config ?? 'zforge.yaml');
  } catch (e) {
    console.error((e as Error).message);
    return 2;
  }
  const folder = resolve(v['evidence-dir'] ?? 'zforge-evidence', v.change);
  const results = checkAcceptance({ folder, config, ...(road === undefined ? {} : { road }) });
  for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}: ${r.detail}`);
  const bad = results.filter((r) => !r.ok).length;
  console.log(bad === 0 ? 'ACCEPTANCE: PASS' : `ACCEPTANCE: FAIL (${bad} failing)`);
  return bad === 0 ? 0 : 1;
}

process.exitCode = main();

import { writeFileSync } from 'node:fs';
import { NET_FUNCTIONS } from '../src/ci/net-shell.ts';
writeFileSync(process.argv[2], NET_FUNCTIONS);

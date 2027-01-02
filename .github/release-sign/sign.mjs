// Signs one file for a release with the public Sigstore service and writes the signed file that `gh attestation verify
// --bundle` reads (release.yml, job `sign`). Nothing is stored at GitHub: a private repository has no place for it.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';
import { attestProvenance } from '@actions/attest';

const [file, out] = process.argv.slice(2);
const sha256 = createHash('sha256').update(readFileSync(file)).digest('hex');
const { bundle } = await attestProvenance({ subjects: [{ name: basename(file), digest: { sha256 } }], sigstore: 'public-good', skipWrite: true, token: '' });
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, `${JSON.stringify(bundle)}\n`);

#!/usr/bin/env node
// Generate the Ed25519 key pair that signs ViperCore licence leases.
//
//   node worker/scripts/gen-license-keys.mjs [outDir]
//
// Writes two files to outDir (default: ./.license-keys, which is gitignored):
//   license-signing-key.pkcs8.b64  PRIVATE. Load it into the Worker with
//                                  `npx wrangler secret put LICENSE_SIGNING_KEY < that-file`,
//                                  then move it to offline storage / a password
//                                  manager and delete it from disk.
//   license-public-key.pem         PUBLIC. Goes into the POS app's
//                                  src/main/license/publicKey.js.
//
// Rotating the key invalidates every lease as soon as the Worker signs with the
// new private key, so ship an app update carrying the new public key first.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

const outDir = resolve(process.argv[2] || '.license-keys');
const privPath = join(outDir, 'license-signing-key.pkcs8.b64');
if (existsSync(privPath)) {
  console.error(`Refusing to overwrite an existing key: ${privPath}`);
  process.exit(1);
}
mkdirSync(outDir, { recursive: true });
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
writeFileSync(privPath, privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64'), { mode: 0o600 });
const pem = publicKey.export({ type: 'spki', format: 'pem' });
writeFileSync(join(outDir, 'license-public-key.pem'), pem);
console.log(`Private key: ${privPath}  (keep secret; load with: npx wrangler secret put LICENSE_SIGNING_KEY)`);
console.log('Public key (for the POS app):');
console.log(pem);

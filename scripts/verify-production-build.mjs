import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimeFiles, verifyByokCode, verifyByokFile } from './byok-release.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const folder = join(root, 'dist-electron');
const marker = JSON.parse(readFileSync(join(folder, 'runtime-build.json'), 'utf8'));
const main = readFileSync(join(folder, 'main.cjs'));
if (marker.version !== 1 || marker.mode !== 'production' || marker.entry !== 'main.cjs'
    || marker.sha256 !== createHash('sha256').update(main).digest('hex')) {
  throw new Error('Production entry or build fingerprint is invalid.');
}
for (const name of runtimeFiles.map(name => 'dist-electron/' + name).concat('dist/index.html', 'LICENSE', 'LICENSE-MIT', 'THIRD_PARTY_NOTICES.md')) {
  if (!existsSync(join(root, name))) throw new Error('Missing production file: ' + name);
}
for (const directory of ['dist-electron', 'dist']) {
  for (const item of readdirSync(join(root, directory), { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name);
    if (item.isSymbolicLink()) throw new Error('Unexpected link under ' + directory);
    const name = path.slice(root.length + 1);
    verifyByokFile(name);
    if (item.isFile() && /\.(?:cjs|mjs|js)$/.test(name)) verifyByokCode(name, readFileSync(path, 'utf8'));
  }
}
console.log(JSON.stringify({ productionEntryVerified: true, directByokOnly: true, mode: marker.mode, sha256: marker.sha256 }));

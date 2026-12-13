import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import { runtimeFiles, verifyByokCode, verifyByokFile } from './byok-release.mjs';
import { dirname, join, normalize, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractFile, getRawHeader, listPackage, statFile } from '@electron/asar';
import { NtExecutable, NtExecutableResource } from 'resedit';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const digest = value => createHash('sha256').update(value).digest('hex');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function assertOrdinaryFile(filename) {
  const info = lstatSync(filename);
  assert(info.isFile() && !info.isSymbolicLink(), `Expected an ordinary package file: ${filename}`);
  assert(info.size > 0, `Package file is empty: ${filename}`);
}

function readOrdinaryFile(filename) {
  assertOrdinaryFile(filename);
  return readFileSync(filename);
}

function verifyCopiedFile(source, destination) {
  assert(digest(readOrdinaryFile(source)) === digest(readOrdinaryFile(destination)),
    `Package resource does not match the current source: ${destination}`);
}

function verifyPackage(directory) {
  const info = lstatSync(directory);
  assert(info.isDirectory() && !info.isSymbolicLink(), 'The package must be an ordinary win-unpacked directory.');
  const resources = join(directory, 'resources');
  const archive = join(resources, 'app.asar');
  assertOrdinaryFile(archive);

  const names = listPackage(archive, {}).map(name => name.replaceAll('\\', '/').replace(/^\/+/, ''));
  const readPackedFile = name => {
    assert(names.includes(name), `Packaged file is missing: ${name}`);
    const nativeName = normalize(name);
    const entry = statFile(archive, nativeName, false);
    assert(!('link' in entry) && !('files' in entry) && !entry.unpacked,
      `Production entry must be a regular file inside ASAR: ${name}`);
    return extractFile(archive, nativeName, false);
  };
  const sourceManifest = JSON.parse(readOrdinaryFile(join(root, 'package.json')).toString('utf8'));
  const manifest = JSON.parse(readPackedFile('package.json').toString('utf8'));
  const marker = JSON.parse(readPackedFile('dist-electron/runtime-build.json').toString('utf8'));
  const main = readPackedFile('dist-electron/main.cjs');
  assert(manifest.version === sourceManifest.version, 'Packaged version does not match package.json.');
  assert(manifest.main === 'dist-electron/main.cjs', 'Packaged main must point to the production entry.');
  assert(manifest.modeldockRuntimeMode === undefined || manifest.modeldockRuntimeMode === 'production',
    'Packaged manifest contains a development or test runtime mode.');
  assert(marker.version === 1 && marker.mode === 'production' && marker.entry === 'main.cjs'
    && marker.sha256 === digest(main), 'Packaged production build fingerprint is invalid.');

  for (const file of readdirSync(resources, { recursive: true })) verifyByokFile(file);
  for (const name of names) {
    verifyByokFile(name);
    if (/^dist(?:-electron)?\/.*\.(?:cjs|mjs|js)$/.test(name)) {
      verifyByokCode(name, readPackedFile(name).toString('utf8'));
    }
  }
  const expected = runtimeFiles.map(name => 'dist-electron/' + name);
  const renderer = join(root, 'dist');
  for (const item of readdirSync(renderer, { recursive: true, withFileTypes: true })) {
    if (item.isFile()) expected.push(join(item.parentPath, item.name).slice(root.length + 1).replaceAll('\\', '/'));
  }
  for (const file of expected) {
    assert(digest(readPackedFile(file)) === digest(readOrdinaryFile(join(root, file))),
      'Packaged entry differs from the current production build: ' + file);
  }

  for (const name of ['LICENSE', 'LICENSE-MIT', 'THIRD_PARTY_NOTICES.md']) {
    verifyCopiedFile(join(root, name), join(resources, 'licenses/modeldock', name));
  }
  for (const category of ['tool-icons', 'material-symbols', 'model-series-icons']) {
    const source = join(root, 'src/renderer/assets', category);
    const files = readdirSync(source).filter(name => /^LICENSE-.*\.txt$/.test(name)
      || name === 'NOTICE.md' || name === 'manifest.json');
    assert(files.some(name => name.startsWith('LICENSE-')), `Source license is missing for ${category}.`);
    for (const name of files) verifyCopiedFile(join(source, name), join(resources, 'licenses', category, name));
  }
  for (const name of ['modeldock.png', 'modeldock-tray.png', 'modeldock.ico', 'modeldock.svg']) {
    verifyCopiedFile(join(root, 'assets', name), join(resources, 'icons', name));
  }
  const wasmName = 'node_modules/sql.js/dist/sql-wasm.wasm';
  assert(names.includes(wasmName) && statFile(archive, normalize(wasmName), false).unpacked === true,
    'SQL WASM must be present in app.asar.unpacked.');
  verifyCopiedFile(join(root, wasmName), join(resources, 'app.asar.unpacked', wasmName));

  const executable = join(directory, 'ModelDock.exe');
  assertOrdinaryFile(executable);
  // 修改点：资源刷新后同时校验 Windows PE 内嵌 ASAR header SHA，避免保留旧记录。
  const exeResources = NtExecutableResource.from(NtExecutable.from(readOrdinaryFile(executable)));
  const integrity = exeResources.entries.find(entry => entry.type === 'INTEGRITY' && entry.id === 'ELECTRONASAR');
  assert(integrity, 'Windows executable is missing the embedded ASAR integrity resource.');
  const integrityEntries = JSON.parse(Buffer.from(integrity.bin).toString('utf8'));
  const expectedHeaderHash = digest(getRawHeader(archive).headerString);
  const matchingEntries = integrityEntries.filter(entry => String(entry.file).split(String.fromCharCode(92)).join('/') === 'resources/app.asar');
  assert(matchingEntries.length === 1 && matchingEntries[0].alg === 'SHA256' && matchingEntries[0].value === expectedHeaderHash,
    'Embedded ASAR integrity does not match the packaged app.asar header.');
  execFileSync(process.execPath, [join(root, 'scripts/verify-exe-icon.mjs'), executable],
    { cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  console.log(JSON.stringify({ windowsPackageVerified: true, version: manifest.version,
    directory, productionEntryVerified: true, resourcesVerified: true, directByokOnly: true,
    iconVerified: true, embeddedAsarIntegrityVerified: true }));
}

try {
  assert(process.argv.length === 3 && process.argv[2],
    'Usage: node scripts/verify-windows-package.mjs <win-unpacked-directory>');
  verifyPackage(resolve(process.argv[2]));
} catch (error) {
  console.error(`Windows package verification failed: ${error.message}`);
  process.exitCode = 1;
}

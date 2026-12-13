import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync, unlinkSync, lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import electron from 'electron';
import assert from 'node:assert/strict';
import { createSmokeProfile, safeTestDirectory } from './smoke-profile.mjs';
import { verifyQaExecutable } from './smoke-package.mjs';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2), noBuild = args.includes('--no-build'), ciNoSandbox = args.includes('--ci-no-sandbox'), x11 = args.includes('--x11'), values = args.filter(value => !['--no-build', '--ci-no-sandbox', '--x11'].includes(value));
if (values.length > 2 || values.some(value => value.startsWith('--'))) throw new Error('Usage: node scripts/smoke-electron.mjs [output] [dedicated-QA-ModelDock.exe] [--no-build] [--ci-no-sandbox]');
if (ciNoSandbox && (process.platform !== 'linux' || process.env.CI !== 'true')) throw new Error('--ci-no-sandbox is restricted to an explicit Linux CI smoke run.');
if (values.some(value => value.split(/[\\/]/).includes('..'))) throw new Error('Smoke paths must not contain traversal.');
const output = resolve(values[0] || 'work/electron-smoke');
let executable = electron, applicationArgs = [join(root, 'work/smoke-runtime')];
if (values[1]) { executable = verifyQaExecutable(resolve(values[1])); applicationArgs = []; }
else {
  if (!noBuild) {
    const npmCli = resolve(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js');
    if (existsSync(npmCli)) execFileSync(process.execPath, [npmCli, 'run', 'build'], { cwd: root, stdio: 'inherit', windowsHide: true });
    else execFileSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'build'], { cwd: root, stdio: 'inherit', windowsHide: true, shell: process.platform === 'win32' });
  }
  execFileSync(process.execPath, [join(root, 'scripts/build-main.mjs'), '--smoke'], { cwd: root, stdio: 'inherit', windowsHide: true });
}
const profile = await createSmokeProfile(output);
if (x11) {
  if (process.platform !== 'linux') throw new Error('--x11 is only supported by the Linux smoke runner.');
  applicationArgs.unshift('--ozone-platform=x11');
}
if (ciNoSandbox) {
  applicationArgs.unshift('--no-sandbox');
}
const reports = ['electron-smoke-error.txt', 'electron-smoke.json', 'electron-smoke.png', 'electron-tools.png', 'electron-api.png'].map(file => join(profile.outputDir, file));
for (const file of reports) {
  const previous = lstatSync(file, { throwIfNoEntry: false });
  if (previous && (!previous.isFile() || previous.isSymbolicLink())) throw new Error('Smoke reports must be regular files.');
  if (previous) unlinkSync(file);
}
const [errorFile, resultFile, screenshot, toolsScreenshot] = reports;
// Electron profile and all client homes are separate fresh directories. An
// accidentally inherited target must not point a smoke write at user settings.
const home = safeTestDirectory(join(profile.outputDir, 'clients', basename(profile.dataDir)), true);
const env = {
  ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'Roaming'), LOCALAPPDATA: join(home, 'Local'),
  CODEX_HOME: join(home, '.codex'), JUNIE_HOME: join(home, '.junie'), COPILOT_HOME: join(home, '.copilot'),
  CLAUDE_CONFIG_DIR: join(home, '.claude'), XDG_CONFIG_HOME: join(home, '.config'),
  XDG_DATA_HOME: join(home, '.local', 'share'), XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local', 'state'),
  MODELDOCK_SMOKE: profile.outputDir, MODELDOCK_DATA_DIR: profile.dataDir, MODELDOCK_SMOKE_NONCE: profile.nonce,
};
for (const key of ['MODELDOCK_DEV_URL', 'ELECTRON_RUN_AS_NODE', 'COPILOT_PROVIDERS_CONFIG', 'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']) delete env[key];

const child = spawn(executable, applicationArgs, { cwd: root, env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
let errors = '', timedOut = false;
child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-8192); });
const deadline = setTimeout(() => { timedOut = true; child.kill(); }, 120000);
try {
  const exitCode = await new Promise((done, reject) => {
    child.once('error', reject);
    child.once('close', done);
  });
  if (timedOut) throw new Error('Electron smoke timed out.');
  if (existsSync(errorFile)) throw new Error(readFileSync(errorFile, 'utf8'));
  assert.equal(exitCode, 0, 'Electron smoke exited unsuccessfully.');
  const value = JSON.parse(readFileSync(resultFile, 'utf8'));
  assert.equal(value.ok, true);
  assert.equal(value.bridge, true);
  assert.match(value.title, /ModelDock/);
  const tools = ['codex', 'claude-code', 'junie', 'opencode', 'opencode-desktop', 'vscode', 'copilot', 'copilot-cli'];
  assert.deepEqual([...value.tools].sort(), tools.sort());
  for (const image of [screenshot, toolsScreenshot]) {
    assert.equal(readFileSync(image).subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'Missing PNG screenshot.');
  }
  console.log(JSON.stringify({ exitCode, bridge: value.bridge, tools: value.tools, screenshot, toolsScreenshot }));
} catch (error) {
  console.error(String(error), errors);
  process.exitCode = 1;
} finally {
  clearTimeout(deadline);
}

// Run with Electron on an interactive Windows desktop. Use the actual production
// entry and preload, never the offscreen smoke build or an existing user profile.
const { app, Tray, dialog } = require('electron');
const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');

const root = resolve(__dirname, '..');
const target = process.argv[2] ? join(resolve(process.argv[2]), 'resources', 'app.asar') : root;
const profile = mkdtempSync(join(tmpdir(), 'modeldock-window-'));
process.env.MODELDOCK_DATA_DIR = profile;
process.env.XDG_CONFIG_HOME = join(profile, 'config');
for (const name of ['CODEX_HOME', 'JUNIE_HOME', 'COPILOT_HOME', 'COPILOT_PROVIDERS_CONFIG', 'CLAUDE_CONFIG_DIR',
  'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT']) delete process.env[name];
dialog.showErrorBox = (title, details) => { console.error(title, details); app.exit(1); };
for (const key of ['home', 'appData', 'userData', 'sessionData']) {
  const folder = join(profile, key);
  mkdirSync(folder);
  app.setPath(key, folder);
}
// Electron launched with a script resolves unpackaged icons relative to scripts/.
app.setAppPath(root);

let tray;
const on = Tray.prototype.on;
Tray.prototype.on = function (name, ...args) {
  if (name === 'click') tray = this;
  return on.call(this, name, ...args);
};

async function until(check, message) {
  const deadline = Date.now() + 10000;
  do {
    if (await check()) return;
    await delay(80);
  } while (Date.now() < deadline);
  throw new Error(message);
}

async function verify(win) {
  const page = win.webContents;
  const visible = () => !win.isDestroyed() && win.isVisible() && !win.isMinimized();
  async function frame(label, selector) {
    await until(visible, label + ' did not show the native window');
    await until(() => page.executeJavaScript(
      'document.visibilityState === "visible" && !!document.querySelector(' + JSON.stringify(selector) + ')?.getClientRects().length'
    ), label + ' did not render a visible control');
    // A single background color (including a dark blank page) must fail.
    await until(async () => {
      const image = await page.capturePage();
      if (image.isEmpty()) return false;
      const pixels = image.resize({ width: 160 }).toBitmap();
      let min = 255, max = 0;
      for (let i = 0; i < pixels.length; i += 4) {
        const brightness = (pixels[i] + pixels[i + 1] + pixels[i + 2]) / 3;
        min = Math.min(min, brightness);
        max = Math.max(max, brightness);
      }
      return max - min > 60;
    }, label + ' produced an empty frame');
    console.log(label + ': visible and painted');
  }
  const providers = '[data-action="new-provider"]';
  await frame('startup', providers);
  await page.executeJavaScript('document.querySelector(\'[data-tool-id="vscode"]\').click()');
  const editor = '[data-tool-workspace="vscode"]';
  await frame('navigation', editor);
  assert.ok(tray, 'no tray listener');
  win.close();
  await until(() => !win.isDestroyed() && !win.isVisible(), 'close did not hide to tray');
  tray.emit('click');
  await frame('reopen from tray', editor);
  win.minimize();
  await until(() => win.isMinimized(), 'window did not minimize');
  tray.emit('click');
  await frame('restore from minimized', editor);
  win.hide();
  app.emit('second-instance', {}, [], root, {});
  await frame('second instance', editor);
}

let passed = false;
app.on('will-quit', () => { if (!passed) app.exit(1); });
const deadline = setTimeout(() => { console.error('Window test timed out'); app.exit(1); }, 45000);
app.once('browser-window-created', (_event, win) => {
  verify(win).then(() => {
    passed = true;
    clearTimeout(deadline);
    app.quit();
  }).catch(error => {
    console.error(error);
    app.exit(1);
  });
});
require(join(target, 'dist-electron/main.cjs'));

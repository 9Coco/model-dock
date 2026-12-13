import { afterAll } from 'vitest';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// Isolate even an adapter accidentally called without an explicit target.
// Run in a fork before any app import can capture a user's real config path.
const parent = realpathSync(tmpdir());
const home = mkdtempSync(join(parent, 'modeldock-test-home-'));
const environment: Record<string, string | undefined> = {
  HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'),
  CODEX_HOME: undefined, COPILOT_HOME: undefined, COPILOT_PROVIDERS_CONFIG: undefined, CLAUDE_CONFIG_DIR: undefined, JUNIE_HOME: undefined,
  OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG_CONTENT: undefined,
  XDG_CONFIG_HOME: undefined, XDG_DATA_HOME: undefined, XDG_STATE_HOME: undefined, XDG_CACHE_HOME: undefined,
};
for (const [key, value] of Object.entries(environment)) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
if (realpathSync(homedir()) !== home) throw new Error('Refusing to run client tests with a non-isolated home.');
afterAll(() => {
  if (dirname(home) !== parent || realpathSync(home) !== home) throw new Error('Test home changed during execution.');
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
});

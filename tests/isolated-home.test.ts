import { expect, it } from 'vitest';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { copilotCliConfigTargets } from '../src/main/copilot-cli-config';

it('keeps even implicit Copilot CLI targets inside the per-suite test home', () => {
  expect(basename(homedir())).toMatch(/^modeldock-test-home-/);
  expect(copilotCliConfigTargets().providersPath).toBe(join(homedir(), '.copilot', 'providers.json'));
  expect(copilotCliConfigTargets().settingsPath).toBe(join(homedir(), '.copilot', 'settings.json'));
});

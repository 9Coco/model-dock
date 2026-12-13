import type { ToolId } from './types';

export const TOOL_CONNECTION_CAPABILITIES = {
  codex: 'single-endpoint',
  'claude-code': 'single-endpoint',
  opencode: 'provider-registry',
  'opencode-desktop': 'provider-registry',
  vscode: 'provider-registry',
  copilot: 'provider-registry',
  'copilot-cli': 'provider-registry',
  junie: 'model-profiles',
} as const satisfies Record<ToolId, 'single-endpoint' | 'provider-registry' | 'model-profiles'>;

export function supportsMultipleSources(tool: ToolId): boolean {
  return TOOL_CONNECTION_CAPABILITIES[tool] !== 'single-endpoint';
}

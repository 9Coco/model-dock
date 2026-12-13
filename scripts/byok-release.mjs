// Source-level checks catch a retired module even if its exports are renamed.
// Only count code that survives esbuild tree-shaking. Runtime-mode validation
// can still recognize a disabled smoke flag or read old database metadata.
const retiredModules = [
  /^src\/main\/(?:.*-smoke|smoke-navigation|flowbridge(?:-.*)?|network-.*|proxy-speed-test|gateway(?:-.*)?|oauth|auth-.*)\.ts$/,
  /^src\/main\/(?:central-.*|jetbrains-.*|trae-.*|relay-.*|dsh-.*|skills|skill-import-dialog|mcp|modeldock-runtime)\.ts$/,
  /^src\/main\/(?:copilot-(?:auth|client-import|import-keychain|provider|codex-responses)|opencode-go-import|vscode-deepseek)\.ts$/,
  /^src\/main\/(?:(?:anthropic|chat-responses|responses-chat)-bridge|upstream-compat|native-messages(?:-errors)?)\.ts$/,
  /^src\/shared\/(?:air|jetbrains(?:-.*)?|trae-relay-models|subscription-names|quota-display|auth-.*|(?:flowbridge|mcp|network|skill)-types)\.ts$/,
];
export function verifyByokInputs(outputs) {
  for (const output of Object.values(outputs)) {
    for (const [file, input] of Object.entries(output.inputs)) {
      if (input.bytesInOutput > 0 && retiredModules.some(pattern => pattern.test(file.replaceAll('\\', '/')))) {
        throw new Error('Retired or QA module in production bundle: ' + file);
      }
    }
  }
}

export const runtimeFiles = ['main.cjs', 'preload.cjs', 'runtime-build.json'];
const forbiddenFiles = /(?:^|\/)(?:flowbridge|trae-bridge|trae-native-relay|modeldock-network[^/]*|sing-box(?:[.-][^/]*)?|wintun\.dll|python(?:\d+)?\.exe|network-mini-preload\.cjs|dsh-profile-worker\.cjs|central-pi-extension\.mjs)(?:\/|$)/i;
export function verifyByokFile(name) {
  const path = name.replaceAll('\\', '/').replace(/^\/+/, '');
  if (forbiddenFiles.test(path)
      || path.startsWith('dist-electron/') && !runtimeFiles.includes(path.slice('dist-electron/'.length))
      || path.startsWith('dist/') && path.endsWith('.map')) {
    throw new Error('Unexpected application resource: ' + name);
  }
}

// Check the assembled app too, including renderer IPC and a stale preload.
// Literal legacy provider IDs and history fields must be safe to migrate.
const removedSymbols = [
  'electron-smoke.json', 'electron-smoke.png', 'verifyByok(', 'synthetic-desktop-smoke-key',
  'FlowBridgeManager', 'showNetworkMini', 'saveNetworkSettings', 'connectNetwork', 'exportPhoneProxy',
  'startGateway', 'stopGateway', 'copyGatewayKey', 'revealGatewayKey', 'setGatewayProviderEnabled',
  'startTraeRelay', 'stopTraeRelay', 'beginCopilotLogin', 'importLocalAccount', 'importRelayClientAccount',
  'beginJetBrainsIdeImport', 'startJetBrainsRelay', 'CentralPiManager', 'TraeRelayManager', 'buildDshPlan',
  '/tool/codex/v1', '/tool/trae/', 'modeldock.trae-bridge',
];
export function verifyByokCode(name, source) {
  for (const symbol of removedSymbols) {
    if (source.includes(symbol)) throw new Error('Retired or QA implementation in ' + name + ': ' + symbol);
  }
}

import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import manifest from '../package.json';

// Exercise the actual release checks, including Windows-style archive paths.
const { verifyByokFile, verifyByokCode, verifyByokInputs, runtimeFiles } = createRequire(import.meta.url)('../scripts/byok-release.mjs');

describe('direct BYOK release boundary', () => {
  it('ships only the app and preload entries, artwork, licenses and database runtime', () => {
    expect(manifest.build.files.filter(path => path.startsWith('dist-electron/')))
      .toEqual(runtimeFiles.map((file: string) => 'dist-electron/' + file));
    expect(manifest.build.asarUnpack).toContain('node_modules/sql.js/dist/sql-wasm.wasm');
    expect(manifest.build.extraResources.every(entry => /^(?:icons|licenses\/)/.test(entry.to))).toBe(true);
    expect(manifest.build.deb.depends).toContain('python3-secretstorage');
    expect(manifest.build.deb.depends.join(' ')).not.toMatch(/iproute2|pkexec|systemd|modeldock-network/);
    expect(manifest.scripts.build).toContain('verify:production');
  });

  it.each([
    String.raw`resources\flowbridge\windows\tun_client.py`, 'dist-electron/dsh-profile-worker.cjs',
    '/dist-electron/network-mini-preload.cjs', 'dist/assets/renderer.js.map', 'dist-electron/main-smoke.cjs',
    'bin/sing-box.exe', 'win/Wintun.dll', 'python/python.exe', 'trae-native-relay',
  ])('rejects stale resources such as %s', file => {
    expect(() => verifyByokFile(file)).toThrow(/Unexpected/);
  });

  it('distinguishes retained legacy data from live proxy IPC', () => {
    expect(() => verifyByokCode('main.cjs', 'legacy.preset === "codex-subscription"')).not.toThrow();
    for (const method of ['connectNetwork', 'revealGatewayKey', 'beginCopilotLogin', 'startTraeRelay']) {
      expect(() => verifyByokCode('preload.cjs', 'invoke("' + method + '")')).toThrow(/Retired/);
    }
  });

  it('rejects code from a deleted service only if the bundler retained it', () => {
    function bundle(path: string, bytesInOutput = 10) {
      return { 'main.cjs': { inputs: { [path]: { bytesInOutput } } } };
    }
    expect(() => verifyByokInputs(bundle('src/main/gateway.ts', 0))).not.toThrow();
    expect(() => verifyByokInputs(bundle('src/main/copilot-credentials-linux.ts'))).not.toThrow();
    expect(() => verifyByokInputs(bundle('src/main/system-network.ts'))).not.toThrow();
    for (const path of [
      'src/main/gateway.ts', 'src/main/oauth.ts', 'src/main/byok-smoke.ts', 'src/main/dsh-runtime.ts',
      'src/main/skills.ts', 'src/main/central-api.ts', 'src/main/vscode-deepseek.ts', 'src/main/copilot-provider.ts',
      'src/main/flowbridge.ts', 'src/main/network-proxy.ts', 'src/main/trae-api.ts', 'src/shared/subscription-names.ts',
    ]) {
      expect(() => verifyByokInputs(bundle(path))).toThrow(/Retired/);
    }
  });
});

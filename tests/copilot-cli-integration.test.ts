import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { Store } from '../src/main/store';
import { applyConfig, buildConfig } from '../src/main/adapters';
import { copilotCliConfigTargets } from '../src/main/copilot-cli-config';
import { ToolSyncUndoManager } from '../src/main/tool-sync-undo';
import { restoreOfficialConfig } from '../src/main/tool-restore';
import type { WireApi } from '../src/shared/types';

const cleanup: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const action of cleanup.splice(0).reverse()) await action(); });
async function fixture(wireApi: WireApi = 'responses') {
  const home = mkdtempSync(join(tmpdir(), 'modeldock-copilot-cli-integration-'));
  const store = await Store.create(join(home, 'data'), { encrypt: value => Buffer.from(value).toString('base64'), decrypt: value => Buffer.from(value, 'base64').toString() });
  cleanup.push(() => { store.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const source = store.saveProvider({ name: 'CLI fixture', kind: 'openai-compatible', baseUrl: 'https://cli-fixture.invalid/v1', enabled: true, apiKey: 'synthetic-cli-upstream-key' });
  const model = store.saveModel({ providerId: source.id, upstreamId: 'native-model', alias: 'cli-local-model', displayName: 'CLI fixture', wireApi, contextWindow: 64000, tools: true, vision: false, enabled: true });
  const other = store.saveModel({ ...model, id: undefined, upstreamId: 'native-other', alias: 'cli-other-model' });
  const before = store.listBindings().find(binding => binding.id === 'copilot-cli')!;
  store.saveBinding({ ...before, enabled: true, mode: 'direct', providerIds: [source.id], modelIds: [model.id], modelSelection: 'selected', defaultModelId: model.id });
  const appData = join(home, 'appdata'), backups = join(home, 'backups');
  const apply = () => applyConfig(store, 'copilot-cli', appData, backups, home);
  return { home, store, source, model, other, before, apply, appData, backups };
}

describe('Copilot CLI independent configuration integration', () => {
  it.each(['responses', 'chat-completions'] as const)('registers native %s credentials and only selected upstream IDs', async wire => {
    const f = await fixture(wire);
    expect(buildConfig(f.store, 'copilot-cli').content).not.toContain('synthetic-cli-upstream-key');
    const target = f.apply(), registry = JSON.parse(readFileSync(target, 'utf8'));
    expect(registry.providers).toHaveLength(1); expect(registry.models).toHaveLength(1);
    expect(registry.providers[0]).toMatchObject({ baseUrl: f.source.baseUrl, apiKey: 'synthetic-cli-upstream-key',
      wireApi: wire === 'responses' ? 'responses' : 'completions' });
    expect(registry.models[0]).toMatchObject({ provider: registry.providers[0].name, id: f.model.upstreamId, wireModel: f.model.upstreamId });
  });

  it('undoes both files and selection together, refusing external edits and leaving desktop/VS Code independent', async () => {
    const f = await fixture(), targets = copilotCliConfigTargets(f.home);
    const originalRegistry = '{"providers":[{"name":"other","baseUrl":"http://127.0.0.1:19191/v1"}],"models":[{"provider":"other","id":"keep"}]}\n';
    const originalSettings = '{\n  // Retain user preference\n  "model": "other/keep",\n  "theme": "dark"\n}\n';
    for (const [path, content] of [[targets.providersPath, originalRegistry], [targets.settingsPath, originalSettings]]) { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
    const unrelated = f.store.listBindings().filter(binding => binding.id === 'copilot' || binding.id === 'vscode');
    const manager = new ToolSyncUndoManager(f.store, { homeDirectory: f.home, appData: f.appData });
    await manager.run('copilot-cli', f.before, () => f.apply());
    expect(manager.status('copilot-cli').available).toBe(true);
    const applied = readFileSync(targets.providersPath, 'utf8'); writeFileSync(targets.providersPath, applied + ' ');
    expect(manager.status('copilot-cli').available).toBe(false);
    await expect(manager.undo('copilot-cli')).rejects.toThrow('修改');
    writeFileSync(targets.providersPath, applied);
    expect(await manager.undo('copilot-cli')).toBe(targets.providersPath);
    expect(readFileSync(targets.providersPath, 'utf8')).toBe(originalRegistry);
    expect(readFileSync(targets.settingsPath, 'utf8')).toBe(originalSettings);
    expect(f.store.listBindings().find(binding => binding.id === 'copilot-cli')).toMatchObject({ enabled: false, providerIds: [], defaultModelId: '' });
    expect(f.store.listBindings().filter(binding => binding.id === 'copilot' || binding.id === 'vscode')).toEqual(unrelated);
  });

  it('routes restore through the CLI adapter without touching account or permission state', async () => {
    const f = await fixture(), targets = copilotCliConfigTargets(f.home);
    f.apply();
    const accountState = join(dirname(targets.providersPath), 'config.json'), permissions = join(dirname(targets.providersPath), 'permissions-config.json');
    writeFileSync(accountState, '{"syntheticAccountState":"keep"}'); writeFileSync(permissions, '{"syntheticPermissions":"keep"}');
    expect(await restoreOfficialConfig(f.store, 'copilot-cli', f.appData, f.backups, f.home)).toBe(targets.providersPath);
    expect(existsSync(targets.providersPath)).toBe(false); expect(existsSync(targets.settingsPath)).toBe(false);
    expect(readFileSync(accountState, 'utf8')).toBe('{"syntheticAccountState":"keep"}');
    expect(readFileSync(permissions, 'utf8')).toBe('{"syntheticPermissions":"keep"}');
  });

  it.skipIf(process.platform !== 'win32')('keeps the key registry private after synchronizing twice and undoing', async () => {
    const f = await fixture(), target = copilotCliConfigTargets(f.home), manager = new ToolSyncUndoManager(f.store, { homeDirectory: f.home, appData: f.appData });
    await manager.run('copilot-cli', f.before, () => f.apply());
    const before = f.store.listBindings().find(binding => binding.id === 'copilot-cli')!;
    f.store.saveBinding({ ...before, modelIds: [f.other.id], defaultModelId: f.other.id });
    await manager.run('copilot-cli', before, () => f.apply()); await manager.undo('copilot-cli');
    expect(JSON.parse(readFileSync(target.providersPath, 'utf8')).models[0].id).toBe(f.model.upstreamId);
    const script = '$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value; $acl=[IO.File]::GetAccessControl($env:MODELDOCK_TEST_PROFILE); $rules=@($acl.GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])); if(!$acl.AreAccessRulesProtected -or $rules.Count -ne 2 -or @($rules | Where-Object {$_.IdentityReference.Value -notin @($sid,"S-1-5-18") -or $_.AccessControlType -ne "Allow" -or $_.FileSystemRights -ne "FullControl"}).Count){throw "Unexpected CLI profile ACL"}; "private"';
    const result = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { windowsHide: true, encoding: 'utf8', env: { ...process.env, MODELDOCK_TEST_PROFILE: target.providersPath } });
    expect(result.trim()).toBe('private');
  });
});

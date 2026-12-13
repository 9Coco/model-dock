import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { applyConfig, codexHistoryKey } from '../src/main/adapters';
import { applyClaudeConfig, claudeHistoryKey } from '../src/main/claude-config';
import { vsCodeConfigTargets, vsCodeHistoryKey } from '../src/main/vscode-config';
import { ToolSyncUndoManager, toolSyncUndoKey, type ToolSyncUndoStore } from '../src/main/tool-sync-undo';
import type { Model, Provider, ToolBinding, ToolId } from '../src/shared/types';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(tool: ToolId = 'codex') {
  const root = mkdtempSync(join(tmpdir(), 'modeldock-sync-undo-')); roots.push(root);
  const states = new Map<string, unknown>(), backups: string[] = [];
  const oldBinding: ToolBinding = { id: tool, name: 'Original label', note: 'Original note', enabled: false, mode: 'direct', providerIds: [], modelIds: [], defaultModelId: '' };
  let binding = structuredClone(oldBinding);
  const provider: Provider = { id: 'fixture-source', name: 'Fixture', kind: 'openai-compatible', presetId: 'deepseek', baseUrl: 'https://api.deepseek.com', enabled: true, authStatus: 'ready', hasSecret: true, note: '' };
  const model: Model = { id: 'fixture-model', providerId: provider.id, upstreamId: 'deepseek-chat', alias: 'fixture-model', displayName: 'Fixture model', wireApi: 'responses', contextWindow: 128000, tools: true, vision: false, enabled: true };
  const store: ToolSyncUndoStore & { listModels(): Model[]; listProviders(): Provider[]; getProvider(): Provider; getSecret(): { apiKey: string } } = {
    dataDir: root,
    getManagedState: <T>(key: string, fallback: T): T => structuredClone(states.has(key) ? states.get(key) as T : fallback),
    setManagedState: vi.fn((key: string, value: unknown) => { states.set(key, structuredClone(value)); }),
    createManagedBackup: vi.fn((_kind: string, value: unknown) => { backups.push(Buffer.from(JSON.stringify(value)).toString('base64')); return join(root, 'backups', `fixture-${backups.length}.enc`); }),
    listBindings: () => [structuredClone(binding)],
    restoreBindingSelection: vi.fn((value: ToolBinding) => { binding = { ...structuredClone(value), name: binding.name, note: binding.note }; }),
    listModels: () => [model], listProviders: () => [provider], getProvider: () => provider,
    getSecret: () => ({ apiKey: 'SYNTHETIC_PRIVATE_SOURCE_KEY' }),
  };
  const manager = new ToolSyncUndoManager(store, { appData: join(root, 'appdata'), homeDirectory: root });
  const write = (path: string, content: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); };
  const activate = () => { binding = { ...binding, enabled: true, mode: 'direct', providerIds: [provider.id], modelIds: [model.id], defaultModelId: model.id }; return structuredClone(binding); };
  const setBinding = (value: ToolBinding) => { binding = structuredClone(value); };
  return { root, states, backups, store, manager, write, oldBinding, activate, setBinding, model, provider };
}

describe('explicit single-step tool synchronization undo', () => {
  it('restores both Codex files, ownership history and the pre-burst source selection, preserving unrelated metadata', async () => {
    const f = fixture(), target = join(f.root, '.codex', 'config.toml'), catalog = join(dirname(target), 'modeldock-models.json');
    const original = 'model_provider="foreign"\nmodel="foreign-model"\n[mcp_servers.keep]\ncommand="keep-mcp"\n';
    const originalCatalog = '{"models":[{"description":"ModelDock · original catalog"}]}';
    f.write(target, original); f.write(catalog, originalCatalog);
    const auth = join(dirname(target), 'auth.json'); f.write(auth, 'SYNTHETIC_ACCOUNT_AUTH_UNTOUCHED');
    f.activate();
    await f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', join(f.root, 'appdata'), join(f.root, 'backups'), f.root));
    expect(readFileSync(target, 'utf8')).toContain('modeldock'); expect(f.manager.status('codex').available).toBe(true);
    const statusText = JSON.stringify(f.manager.status('codex')); expect(statusText).not.toContain('PRIVATE'); expect(statusText).not.toContain(original);
    const active = f.store.listBindings()[0]; f.setBinding({ ...active, name: 'New independent label', note: 'New independent note' });
    expect(await f.manager.undo('codex')).toBe(target);
    expect(readFileSync(target, 'utf8')).toBe(original); expect(readFileSync(catalog, 'utf8')).toBe(originalCatalog);
    expect(readFileSync(auth, 'utf8')).toBe('SYNTHETIC_ACCOUNT_AUTH_UNTOUCHED'); expect(f.store.getManagedState(codexHistoryKey(target), null)).toBeNull();
    expect(f.store.listBindings()[0]).toMatchObject({ enabled: false, providerIds: [], modelIds: [], defaultModelId: '', name: 'New independent label', note: 'New independent note' });
    expect(f.manager.status('codex').available).toBe(false); await expect(f.manager.undo('codex')).rejects.toThrow('尚无');
    expect(f.backups.every(backup => !backup.includes('SYNTHETIC_PRIVATE'))).toBe(true);
  });
  it('removes only newly created configuration files on undo and never replays writes when reopened', async () => {
    const f = fixture('vscode'), target = join(f.root, 'appdata', 'Code', 'User', 'chatLanguageModels.json');
    f.activate(); await f.manager.run('vscode', f.oldBinding, () => applyConfig(f.store, 'vscode', join(f.root, 'appdata'), join(f.root, 'backups'), f.root));
    expect(existsSync(target)).toBe(true);
    const writes = vi.mocked(f.store.setManagedState).mock.calls.length;
    const reopened = new ToolSyncUndoManager(f.store, { appData: join(f.root, 'appdata'), homeDirectory: f.root });
    expect(reopened.status('vscode').available).toBe(true); expect(vi.mocked(f.store.setManagedState)).toHaveBeenCalledTimes(writes);
    await reopened.undo('vscode'); expect(existsSync(target)).toBe(false); expect(existsSync(dirname(target))).toBe(true);
  });
  it('refuses a historical two-file checkpoint instead of restoring a proxy', async () => {
    const f = fixture('vscode'), appData = join(f.root, 'appdata');
    const { modelsPath, settingsPath } = vsCodeConfigTargets(appData);
    const snapshot = (path: string, content: string) => ({ path, content, mode: 0o600 });
    const settings = '{"http.proxy":"http://127.0.0.1:7890"}';
    f.write(modelsPath, '[{}]'); f.write(settingsPath, settings);
    f.states.set(toolSyncUndoKey('vscode'), {
      version: 1, kind: 'files', tool: 'vscode', syncedAt: 1, beforeBinding: f.oldBinding, appliedBinding: f.activate(),
      beforeFiles: [snapshot(modelsPath, '[]'), snapshot(settingsPath, '{"http.proxy":"http://127.0.0.1:8080"}')],
      appliedFiles: [snapshot(modelsPath, '[{}]'), snapshot(settingsPath, settings)], beforeStates: [], appliedStates: [],
    });
    expect(f.manager.status('vscode').available).toBe(false);
    await expect(f.manager.undo('vscode')).rejects.toThrow('无效');
    expect(readFileSync(modelsPath, 'utf8')).toBe('[{}]');
    expect(readFileSync(settingsPath, 'utf8')).toBe(settings);
    expect(f.store.setManagedState).not.toHaveBeenCalled();
  });
  it.each([true, false])('never reclaims an editor proxy after undoing a native VS Code model sync (legacy ownership=%s)', async owned => {
    const f = fixture('vscode'), appData = join(f.root, 'appdata');
    const { modelsPath, settingsPath } = vsCodeConfigTargets(appData);
    const old = 'http://127.0.0.1:8080', external = 'http://127.0.0.1:7890';
    const key = vsCodeHistoryKey(modelsPath);
    f.write(modelsPath, '[]');
    f.write(settingsPath, JSON.stringify({ 'editor.fontSize': 16, 'http.proxy': owned ? old : external }));
    f.states.set(key, { version: 1, modelsPath, settingsPath, proxy: { before: { present: false }, applied: { present: true, value: old } } });
    f.activate();
    await f.manager.run('vscode', f.oldBinding, () => applyConfig(f.store, 'vscode', appData, join(f.root, 'backups'), f.root));
    expect(parseJsonc(readFileSync(settingsPath, 'utf8'))).toEqual({ 'editor.fontSize': 16, ...(owned ? {} : { 'http.proxy': external }) });
    expect(f.store.getManagedState(key, null)).toBeNull();
    const saved = f.store.getManagedState<any>(toolSyncUndoKey('vscode'), null);
    expect(saved.beforeFiles.map((file: { path: string }) => file.path)).toEqual([modelsPath]);
    expect(JSON.stringify(saved)).not.toContain('http.proxy');
    const current = '{"editor.fontSize":18,"http.proxy":"http://127.0.0.1:8888"}';
    f.write(settingsPath, current);
    expect(f.manager.status('vscode').available).toBe(true);
    await f.manager.undo('vscode');
    expect(readFileSync(modelsPath, 'utf8')).toBe('[]');
    expect(readFileSync(settingsPath, 'utf8')).toBe(current);
    expect(f.store.getManagedState(key, null)).toBeNull();
  });
  it('never replays obsolete aggregate credentials from a persisted checkpoint', async () => {
    const f = fixture(), appData = join(f.root, 'appdata');
    f.activate();
    const target = await f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', appData, join(f.root, 'backups'), f.root));
    const key = toolSyncUndoKey('codex'), saved = f.store.getManagedState<any>(key, null);
    saved.beforeBinding.mode = 'aggregate';
    saved.beforeFiles[0].content = 'model_provider="modeldock"\n[model_providers.modeldock]\nbase_url="http://127.0.0.1:18181/v1"';
    f.states.set(key, saved);
    expect(f.manager.status('codex').available).toBe(false);
    await expect(f.manager.undo('codex')).rejects.toThrow('无效');
    expect(readFileSync(target, 'utf8')).toContain(f.provider.baseUrl);
  });
  it.each(['file', 'catalog', 'binding', 'ownership'] as const)('rejects external %s edits before changing any part of a Codex checkpoint', async changed => {
    const f = fixture(), target = join(f.root, '.codex', 'config.toml'), catalog = join(dirname(target), 'modeldock-models.json');
    f.write(target, 'model="original"\n'); f.activate();
    await f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', join(f.root, 'appdata'), join(f.root, 'backups'), f.root));
    if (changed === 'file') f.write(target, 'model="external"\n');
    if (changed === 'catalog') f.write(catalog, '{"models":[],"external":true}');
    if (changed === 'binding') f.setBinding({ ...f.store.listBindings()[0], defaultModelId: '' });
    if (changed === 'ownership') f.states.set(codexHistoryKey(target), { external: true });
    const configured = readFileSync(target, 'utf8'), currentCatalog = readFileSync(catalog, 'utf8'), binding = f.store.listBindings()[0], state = f.store.getManagedState(codexHistoryKey(target), null);
    expect(f.manager.status('codex').available).toBe(false); await expect(f.manager.undo('codex')).rejects.toThrow('其他操作修改');
    expect(readFileSync(target, 'utf8')).toBe(configured); expect(readFileSync(catalog, 'utf8')).toBe(currentCatalog);
    expect(f.store.listBindings()[0]).toEqual(binding); expect(f.store.getManagedState(codexHistoryKey(target), null)).toEqual(state);
    expect(f.store.getManagedState(toolSyncUndoKey('codex'), null)).not.toBeNull();
  });
  it('does not register a failed native apply and retains the last successful checkpoint', async () => {
    const f = fixture('opencode'), target = join(f.root, '.config', 'opencode', 'opencode.jsonc');
    f.write(target, '{\n// original comment\n"mcp":{"keep":{}}\n}'); f.activate();
    await f.manager.run('opencode', f.oldBinding, () => applyConfig(f.store, 'opencode', f.root, join(f.root, 'backups'), f.root));
    const saved = f.store.getManagedState(toolSyncUndoKey('opencode'), null), configured = readFileSync(target, 'utf8');
    await expect(f.manager.run('opencode', f.store.listBindings()[0], async () => { throw new Error('synthetic apply rolled back'); })).rejects.toThrow('synthetic');
    expect(f.store.getManagedState(toolSyncUndoKey('opencode'), null)).toEqual(saved); expect(readFileSync(target, 'utf8')).toBe(configured);
  });
  it('keeps the last useful checkpoint for an explicit no-op resync', async () => {
    const f = fixture('opencode'), target = join(f.root, '.config', 'opencode', 'opencode.json');
    f.write(target, '{"mcp":{"keep":{}}}'); f.activate();
    const apply = () => applyConfig(f.store, 'opencode', f.root, join(f.root, 'backups'), f.root);
    await f.manager.run('opencode', f.oldBinding, apply); const saved = f.store.getManagedState(toolSyncUndoKey('opencode'), null);
    await f.manager.run('opencode', undefined, () => target);
    expect(f.store.getManagedState(toolSyncUndoKey('opencode'), null)).toEqual(saved);
    await f.manager.undo('opencode'); expect(readFileSync(target, 'utf8')).toBe('{"mcp":{"keep":{}}}');
  });
  it.each([true, false])('restores original OpenCode restrictions and CRLF comments exactly after undo, with prior allowlist=%s', async hasAllowlist => {
    const f = fixture('opencode'), target = join(f.root, '.config', 'opencode', 'opencode.jsonc');
    const original = `{
  // original allowlist and explicit denials must return together
  ${hasAllowlist ? '"enabled_providers": ["foreign", "modeldock-retired"],' : '// no provider allowlist existed before synchronization'}
  "disabled_providers": ["modeldock-fixture-source", "blocked-foreign"],
  "model": "foreign/legacy",
  "provider": {"foreign": {"models": {"legacy": {}}}},
  "mcp": {"keep": {}}
}`.replace(/\n/g, '\r\n');
    f.write(target, original); f.activate();
    await f.manager.run('opencode', f.oldBinding, () => applyConfig(f.store, 'opencode', f.root, join(f.root, 'backups'), f.root));
    const configured = parseJsonc(readFileSync(target, 'utf8'));
    expect(configured.enabled_providers).toEqual(hasAllowlist ? ['foreign', 'modeldock-fixture-source'] : undefined);
    expect(configured.providers['modeldock-fixture-source'].settings.baseURL).toBe(f.provider.baseUrl);
    expect(configured.disabled_providers).toEqual(['blocked-foreign']);
    expect(f.manager.status('opencode').available).toBe(true);
    await f.manager.undo('opencode');
    expect(readFileSync(target, 'utf8')).toBe(original);
    expect(Object.hasOwn(parseJsonc(readFileSync(target, 'utf8')), 'enabled_providers')).toBe(hasAllowlist);
    expect(f.store.listBindings()[0]).toEqual(f.oldBinding);
  });
  it('rolls a completed sync back when the encrypted undo record cannot be committed', async () => {
    const f = fixture(), target = join(f.root, '.codex', 'config.toml'), original = 'model="original"\n'; f.write(target, original); f.activate();
    vi.mocked(f.store.setManagedState).mockImplementation((key, value) => { if (key === toolSyncUndoKey('codex') && value !== null) throw new Error('synthetic encrypted storage failure'); f.states.set(key, structuredClone(value)); });
    await expect(f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', f.root, join(f.root, 'backups'), f.root))).rejects.toThrow('已恢复撤销前');
    expect(readFileSync(target, 'utf8')).toBe(original); expect(existsSync(join(dirname(target), 'modeldock-models.json'))).toBe(false);
    expect(f.store.getManagedState(codexHistoryKey(target), null)).toBeNull(); expect(f.store.listBindings()[0].enabled).toBe(false);
  });
  it('rolls partial undo back when a later file replacement fails and allows a retry', async () => {
    const f = fixture(), target = join(f.root, '.codex', 'config.toml'); f.write(target, 'model="original"\n'); f.activate();
    await f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', f.root, join(f.root, 'backups'), f.root));
    const configured = readFileSync(target, 'utf8'), catalog = readFileSync(join(dirname(target), 'modeldock-models.json'), 'utf8');
    let failOnce = true;
    const failing = new ToolSyncUndoManager(f.store, { appData: join(f.root, 'appdata'), homeDirectory: f.root, replaceFile: (path, content) => {
      if (path.endsWith('modeldock-models.json') && failOnce) { failOnce = false; throw new Error('synthetic replacement failure'); }
      if (content === null) rmSync(path); else writeFileSync(path, content);
    } });
    await expect(failing.undo('codex')).rejects.toThrow('已恢复撤销前');
    expect(readFileSync(target, 'utf8')).toBe(configured); expect(readFileSync(join(dirname(target), 'modeldock-models.json'), 'utf8')).toBe(catalog);
    expect(f.manager.status('codex').available).toBe(true); await f.manager.undo('codex');
  });
  it.each(['ownership', 'binding', 'consume'] as const)('rolls undo back if committing its %s phase fails and preserves the original checkpoint', async phase => {
    const f = fixture(), target = join(f.root, '.codex', 'config.toml'); f.write(target, 'model="original"\n'); f.activate();
    await f.manager.run('codex', f.oldBinding, () => applyConfig(f.store, 'codex', f.root, join(f.root, 'backups'), f.root));
    const configured = readFileSync(target, 'utf8'), oldRecord = f.store.getManagedState(toolSyncUndoKey('codex'), null), binding = f.store.listBindings()[0];
    let failOnce = true;
    if (phase === 'binding') vi.mocked(f.store.restoreBindingSelection).mockImplementation(value => {
      f.setBinding(value); if (failOnce) { failOnce = false; throw new Error('synthetic post-write binding failure'); }
    });
    else vi.mocked(f.store.setManagedState).mockImplementation((key, value) => {
      f.states.set(key, structuredClone(value));
      if (failOnce && (phase === 'ownership' ? key === codexHistoryKey(target) : key === toolSyncUndoKey('codex') && value === null)) { failOnce = false; throw new Error('synthetic post-write state failure'); }
    });
    await expect(f.manager.undo('codex')).rejects.toThrow('已恢复撤销前');
    expect(readFileSync(target, 'utf8')).toBe(configured); expect(f.store.listBindings()[0]).toEqual(binding); expect(f.store.getManagedState(toolSyncUndoKey('codex'), null)).toEqual(oldRecord);
    expect(f.manager.status('codex').available).toBe(true); await f.manager.undo('codex'); expect(readFileSync(target, 'utf8')).toBe('model="original"\n');
  });
  it('restores Claude settings and its ownership journal together, including original unrelated privacy and MCP settings', async () => {
    const f = fixture('claude-code'), target = join(f.root, '.claude', 'settings.json');
    const original = '{"env":{"ANTHROPIC_BASE_URL":"https://original.fixture","PRIVATE_USER_ENV":"keep"},"mcpServers":{"keep":{}},"model":"original"}'; f.write(target, original);
    f.activate(); await f.manager.run('claude-code', f.oldBinding, () => applyClaudeConfig(f.store, join(f.root, 'backups'), f.root));
    expect(readFileSync(target, 'utf8')).toContain('https://api.deepseek.com/anthropic'); expect(f.store.getManagedState(claudeHistoryKey(target), null)).not.toBeNull();
    await f.manager.undo('claude-code'); expect(readFileSync(target, 'utf8')).toBe(original); expect(f.store.getManagedState(claudeHistoryKey(target), null)).toBeNull();
  });
  it('recovers an interrupted Claude adapter transaction before capturing a new undo baseline', async () => {
    const f = fixture('claude-code'), target = join(f.root, '.claude', 'settings.json'), original = '{"model":"original","future":true}';
    f.write(target, original); f.activate(); applyClaudeConfig(f.store, join(f.root, 'backups'), f.root);
    const pending = f.backups.map(text => JSON.parse(Buffer.from(text, 'base64').toString('utf8'))).find(value => value.modeldockPending === 1);
    expect(pending).toBeDefined(); f.states.set(claudeHistoryKey(target), pending);
    f.model.upstreamId = 'updated-model';
    await f.manager.run('claude-code', f.oldBinding, () => applyClaudeConfig(f.store, join(f.root, 'backups'), f.root));
    const checkpoint = f.store.getManagedState<any>(toolSyncUndoKey('claude-code'), null);
    expect(checkpoint.beforeFiles[0].content).toBe(original); expect(checkpoint.beforeStates[0].value).toBeNull();
    await f.manager.undo('claude-code'); expect(readFileSync(target, 'utf8')).toBe(original); expect(f.states.get(claudeHistoryKey(target))).toBeNull();
  });
  it('keeps restored credentials private even when the original file permissions were permissive', async () => {
    const f = fixture('claude-code'), target = join(f.root, '.claude', 'settings.json'), original = '{"env":{"ANTHROPIC_AUTH_TOKEN":"SYNTHETIC_OLD_KEY"}}';
    f.write(target, original); chmodSync(target, 0o644); f.activate();
    await f.manager.run('claude-code', f.oldBinding, () => applyClaudeConfig(f.store, join(f.root, 'backups'), f.root));
    await f.manager.undo('claude-code'); expect(readFileSync(target, 'utf8')).toBe(original);
    if (process.platform !== 'win32') expect(statSync(target).mode & 0o777).toBe(0o600);
  });
  it.each(['dsh', 'webstorm', 'air', 'rider'])('refuses a retired destination %s before invoking any native write', async retired => {
    const f = fixture(), operation = vi.fn();
    await expect(f.manager.run(retired as ToolId, undefined, operation)).rejects.toThrow('无效');
    expect(operation).not.toHaveBeenCalled();
    expect(f.store.createManagedBackup).not.toHaveBeenCalled();
    expect(f.store.setManagedState).not.toHaveBeenCalled();
  });
});

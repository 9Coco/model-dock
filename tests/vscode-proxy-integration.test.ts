import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { Store } from '../src/main/store';
import { applyConfig } from '../src/main/adapters';
import { ToolSyncUndoManager, toolSyncUndoKey } from '../src/main/tool-sync-undo';
import { restoreOfficialConfig } from '../src/main/tool-restore';
import { vsCodeConfigTargets, vsCodeHistoryKey } from '../src/main/vscode-config';

const cleanup: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const action of cleanup.splice(0).reverse()) action();
});
const originalModels = '[\n  // Keep the built-in source\n  {"vendor":"copilot","name":"Built-in"},\n  {"vendor":"customendpoint","name":"Original custom source","models":[]}\n]\n';
const originalSettings = '{\n  // Keep the user network and editor preferences\n  "http.noProxy": ["localhost", "127.0.0.1", "::1"],\n  "workbench.colorTheme": "Dark Modern"\n}\n';
function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}
async function fixture() {
  const home = mkdtempSync(join(tmpdir(), 'modeldock-vscode-proxy-integration-'));
  const store = await Store.create(join(home, 'data'), {
    encrypt: value => Buffer.from(value).toString('base64'),
    decrypt: value => Buffer.from(value, 'base64').toString(),
  });
  cleanup.push(() => { store.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const source = store.saveProvider({ name: 'VS Code fixture', kind: 'openai-compatible', baseUrl: 'https://vscode-fixture.invalid/v1', enabled: true, apiKey: 'synthetic-vscode-upstream-key' });
  const model = store.saveModel({ providerId: source.id, upstreamId: 'native-model', alias: 'vscode-local-model', displayName: 'VS Code fixture', wireApi: 'responses', contextWindow: 64000, tools: true, vision: false, enabled: true });
  const other = store.saveModel({ ...model, id: undefined, upstreamId: 'native-other', alias: 'vscode-other-model' });
  const before = store.listBindings().find(binding => binding.id === 'vscode')!;
  store.saveBinding({ ...before, enabled: true, vscodeSyncScope: 'managed', mode: 'direct', providerIds: [source.id], modelIds: [model.id], modelSelection: 'selected', defaultModelId: model.id });
  const appData = join(home, 'appdata'), backups = join(home, 'backups'), targets = vsCodeConfigTargets(appData);
  const historyKey = vsCodeHistoryKey(targets.modelsPath);
  const manager = new ToolSyncUndoManager(store, { appData, homeDirectory: home });
  const apply = () => applyConfig(store, 'vscode', appData, backups, home);
  const binding = () => store.listBindings().find(item => item.id === 'vscode')!;
  const history = () => store.getManagedState<unknown>(historyKey, null);
  const checkpoint = () => store.getManagedState<unknown>(toolSyncUndoKey('vscode'), null);
  const readModels = () => readFileSync(targets.modelsPath, 'utf8');
  const readSettings = () => readFileSync(targets.settingsPath, 'utf8');
  const restore = () => restoreOfficialConfig(store, 'vscode', appData, backups, home);
  return { home, store, source, model, other, before, appData, backups, targets, manager, apply, binding, history, checkpoint, readModels, readSettings, restore };
}

describe('VS Code BYOK through public tool entry points', () => {
  it('undoes managed models and binding without touching user network settings', async () => {
    const f = await fixture();
    write(f.targets.modelsPath, originalModels); write(f.targets.settingsPath, originalSettings);
    await f.manager.run('vscode', f.before, () => f.apply());
    const models = parseJsonc(f.readModels());
    expect(models[1].name).toBe('Original custom source');
    expect(models[2].models[0]).toMatchObject({ id: f.model.upstreamId, url: f.source.baseUrl + '/responses' });
    const manual = '{"http.proxy":"http://localhost:7890"}';
    write(f.targets.settingsPath, manual);
    await f.manager.undo('vscode');
    expect(f.readModels()).toBe(originalModels);
    expect(f.readSettings()).toBe(manual);
    expect(f.binding().enabled).toBe(false);
  });

  it.each(['sync', 'restore'])('releases an owned legacy proxy during explicit %s only', async action => {
    const f = await fixture();
    const saved = 'http://127.0.0.1:19876';
    const proxy = { before: { present: false }, applied: { present: true, value: saved } };
    write(f.targets.settingsPath, JSON.stringify({ ...parseJsonc(originalSettings), 'http.proxy': saved }));
    write(f.targets.modelsPath, originalModels);
    f.store.setManagedState(vsCodeHistoryKey(f.targets.modelsPath), { version: 1, ...f.targets, proxy });
    if (action === 'sync') await f.manager.run('vscode', f.before, () => f.apply());
    else await f.restore();
    expect(parseJsonc(f.readSettings())).toEqual(parseJsonc(originalSettings));
    expect(f.history()).toBeNull();
  });
});

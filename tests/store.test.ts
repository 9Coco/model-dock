import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { Store } from '../src/main/store';
import initSqlJs from 'sql.js';
import type { ModelInput } from '../src/shared/types';

const folders: string[] = [];
const stores: Store[] = [];
async function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'modeldock-store-')); folders.push(dir);
  const codec = { encrypt: (value: string) => `test:${Buffer.from(value).toString('base64')}`, decrypt: (value: string) => Buffer.from(value.slice(5), 'base64').toString() };
  const store = await Store.create(dir, codec); stores.push(store); return { store, dir, codec };
}
function model(providerId: string, alias = 'test/model'): ModelInput { return { providerId, alias, upstreamId: 'upstream-id', displayName: 'Test Model', wireApi: 'chat-completions', contextWindow: 64000, tools: true, vision: false, enabled: true }; }
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true }); });
describe('model reasoning effort persistence', () => {
  it('round-trips supported levels and the default level through reopen', async () => {
    const { store, dir, codec } = await setup();
    const source = store.listProviders()[0];
    const saved = store.saveModel({ ...model(source.id, 'reasoning/model'), reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' });
    expect(saved.reasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(saved.defaultReasoningEffort).toBe('medium');
    store.close();
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    const loaded = reopened.listModels().find(item => item.alias === 'reasoning/model')!;
    expect(loaded.reasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(loaded.defaultReasoningEffort).toBe('medium');
  });
  it('rejects unknown or duplicate levels and a default outside the supported list', async () => {
    const { store } = await setup();
    const source = store.listProviders()[0];
    expect(() => store.saveModel({ ...model(source.id, 'unknown-level'), reasoningEfforts: ['ultra' as never] })).toThrow('思考强度级别无效');
    expect(() => store.saveModel({ ...model(source.id, 'duplicate-level'), reasoningEfforts: ['low', 'low'] })).toThrow('思考强度级别无效');
    expect(() => store.saveModel({ ...model(source.id, 'foreign-default'), reasoningEfforts: ['low'], defaultReasoningEffort: 'high' })).toThrow('默认思考强度');
    expect(() => store.saveModel({ ...model(source.id, 'empty-default'), reasoningEfforts: [], defaultReasoningEffort: 'low' })).toThrow('默认思考强度');
    expect(store.listModels()).toEqual([]);
  });
  it('normalizes models without reasoning metadata to empty levels and no default', async () => {
    const { store } = await setup();
    const source = store.listProviders()[0];
    const saved = store.saveModel(model(source.id, 'plain/model'));
    expect(saved.reasoningEfforts).toEqual([]);
    expect(saved.defaultReasoningEffort).toBeUndefined();
    expect(store.listModels()[0].reasoningEfforts).toEqual([]);
  });
  it('migrates a pre-reasoning models table without losing existing rows', async () => {
    const { store, dir, codec } = await setup();
    const source = store.listProviders()[0];
    store.saveModel(model(source.id, 'legacy/model')); store.close();
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const legacy = new SQL.Database(readFileSync(join(dir, 'modeldock.sqlite')));
    legacy.run('ALTER TABLE models DROP COLUMN reasoning_efforts');
    legacy.run('ALTER TABLE models DROP COLUMN default_reasoning_effort');
    writeFileSync(join(dir, 'modeldock.sqlite'), legacy.export()); legacy.close();
    const migrated = await Store.create(dir, codec); stores.push(migrated);
    const loaded = migrated.listModels().find(item => item.alias === 'legacy/model')!;
    expect(loaded.reasoningEfforts).toEqual([]);
    expect(loaded.defaultReasoningEffort).toBeUndefined();
  });
});

describe('separate model specifications persistence and migration', () => {
  it('round-trips high input/output limits and explicit false capabilities without adding unknown fields', async () => {
    const { store, dir, codec } = await setup();
    const source = store.listProviders()[0];
    const saved = store.saveModel({ ...model(source.id, 'high-budget'), contextWindow: 1050000,
      maxInputTokens: 922000, maxOutputTokens: 128000, thinking: true, reasoningEffortFormat: 'responses',
      adaptiveThinking: false, minThinkingBudget: 1024, maxThinkingBudget: 32768 });
    const plain = store.saveModel({ ...model(source.id, 'no-new-specs'), maxInputTokens: undefined });
    expect(plain).not.toHaveProperty('maxInputTokens');
    store.close();
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    expect(reopened.listModels()).toEqual([saved, plain]);
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const raw = new SQL.Database(readFileSync(join(dir, 'modeldock.sqlite')));
    try {
      expect(JSON.parse(String(raw.exec('SELECT specs_json FROM models WHERE id=?', [saved.id])[0].values[0][0]))).toEqual({
        maxInputTokens: 922000, maxOutputTokens: 128000, thinking: true, reasoningEffortFormat: 'responses',
        adaptiveThinking: false, minThinkingBudget: 1024, maxThinkingBudget: 32768,
      });
      expect(raw.exec('SELECT specs_json FROM models WHERE id=?', [plain.id])[0].values[0][0]).toBe('{}');
    } finally { raw.close(); }
  });
  it('migrates only the new specification container and preserves old model values and object shape', async () => {
    const { store, dir, codec } = await setup();
    const saved = store.saveModel({ ...model(store.listProviders()[0].id, 'old-model'), contextWindow: 128000, tools: false,
      reasoningEfforts: [], enabled: false }); store.close();
    const filename = join(dir, 'modeldock.sqlite');
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const old = new SQL.Database(readFileSync(filename)); old.run('ALTER TABLE models DROP COLUMN specs_json');
    writeFileSync(filename, old.export()); old.close();
    const clientDir = join(dir, 'client'); mkdirSync(clientDir); const client = join(clientDir, 'settings.json'); writeFileSync(client, '{"keep":"old-client"}');
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    expect(reopened.listModels()).toEqual([saved]);
    expect(readFileSync(client, 'utf8')).toBe('{"keep":"old-client"}');
    reopened.close(); const raw = new SQL.Database(readFileSync(filename));
    try {
      const columns = raw.exec('PRAGMA table_info(models)')[0].values;
      expect(columns.filter(row => row[1] === 'specs_json')).toHaveLength(1);
      expect(raw.exec('SELECT specs_json FROM models')[0].values).toEqual([['{}']]);
    } finally { raw.close(); }
  });
  it.each([
    { maxOutputTokens: -1 }, { maxInputTokens: 1.5 }, { maxOutputTokens: Number.MAX_SAFE_INTEGER + 1 },
    { thinking: 'true' }, { adaptiveThinking: 1 }, { reasoningEffortFormat: 'unknown' },
    { minThinkingBudget: 2048, maxThinkingBudget: 1024 },
  ])('rejects malformed specifications and rolls back the complete batch (%j)', async invalid => {
    const { store } = await setup(); const source = store.listProviders()[0];
    expect(() => store.saveModels([model(source.id, 'valid-first'), { ...model(source.id, 'invalid-second'), ...invalid } as ModelInput])).toThrow();
    expect(store.listModels()).toEqual([]);
  });
  it('retains explicit zero/false and ignores invalid or unrelated keys when reading stored JSON', async () => {
    const { store, dir, codec } = await setup(); const source = store.listProviders()[0];
    const saved = store.saveModel({ ...model(source.id, 'zero-false'), maxOutputTokens: 0, maxInputTokens: 0, thinking: false, adaptiveThinking: false });
    store.close(); const filename = join(dir, 'modeldock.sqlite');
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const raw = new SQL.Database(readFileSync(filename));
    raw.run('UPDATE models SET specs_json=? WHERE id=?', [JSON.stringify({ maxOutputTokens: 0, maxInputTokens: 0, thinking: false,
      adaptiveThinking: false, unrelated: 'ignored', alias: 'forged', minThinkingBudget: -1, reasoningEffortFormat: 1 }), saved.id]);
    writeFileSync(filename, raw.export()); raw.close();
    const reopened = await Store.create(dir, codec); stores.push(reopened); expect(reopened.listModels()).toEqual([saved]);
  });
});

describe('real SQLite storage', () => {
  it('encrypts private managed backups through the existing codec without copying unrelated SQLite contents', async () => {
    const { store, dir, codec } = await setup();
    const source = store.listProviders().find(provider => provider.kind === 'openai-compatible')!;
    store.setSecret(source.id, { apiKey: 'PRIVATE_UNRELATED_ACCOUNT_KEY' });
    const payload = { version: 1, target: 'synthetic-profile', previous: { apiKey: 'PRIVATE_MANAGED_OLD_KEY' }, models: [{ id: 'managed-model' }] };
    const first = store.createManagedBackup('copilot-sync', payload), second = store.createManagedBackup('copilot-sync', payload);
    expect(first).not.toBe(second); expect(relative(join(dir, 'backups'), first).startsWith('..')).toBe(false);
    const bytes = readFileSync(first, 'utf8');
    expect(bytes.startsWith('test:')).toBe(true); expect(bytes).not.toContain('PRIVATE_MANAGED_OLD_KEY'); expect(bytes).not.toContain('PRIVATE_UNRELATED_ACCOUNT_KEY');
    expect(JSON.parse(codec.decrypt(bytes))).toEqual(payload);
    expect(codec.decrypt(bytes)).not.toContain('PRIVATE_UNRELATED_ACCOUNT_KEY');
    expect(bytes.startsWith('SQLite format 3')).toBe(false);
    if (process.platform !== 'win32') {
      expect(statSync(first).mode & 0o777).toBe(0o600); expect(statSync(dirname(first)).mode & 0o777).toBe(0o700);
    }
  });
  it('rejects invalid managed backup names and payloads before creating any backup files', async () => {
    const { store, dir } = await setup();
    const circular: Record<string, unknown> = {}; circular.self = circular;
    for (const kind of ['../outside', '', 'with/slash', 'invalid\nkind']) expect(() => store.createManagedBackup(kind, { id: 'fixture' })).toThrow('类型无效');
    expect(() => store.createManagedBackup('copilot-sync', undefined)).toThrow('加密管理备份');
    expect(() => store.createManagedBackup('copilot-sync', circular)).toThrow('加密管理备份');
    expect(() => store.createManagedBackup('copilot-sync', 'x'.repeat(8 * 1024 * 1024 + 1))).toThrow('加密管理备份');
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });
  it('contains secret-bearing codec failures and never writes a plaintext fallback backup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'modeldock-managed-backup-')); folders.push(dir);
    let broken = false;
    const codec = { encrypt(value: string) { if (broken) throw new Error('PRIVATE_CODEC_FAILURE'); return `test:${Buffer.from(value).toString('base64')}`; }, decrypt(value: string) { return Buffer.from(value.slice(5), 'base64').toString(); } };
    const store = await Store.create(dir, codec); stores.push(store); broken = true;
    let failure: unknown; try { store.createManagedBackup('copilot-sync', { apiKey: 'PRIVATE_MANAGED_KEY' }); } catch (error) { failure = error; }
    expect(failure).toBeInstanceOf(Error); expect(String(failure)).toContain('无法创建加密管理备份'); expect(String(failure)).not.toMatch(/PRIVATE_|apiKey/);
    expect(existsSync(join(dir, 'backups'))).toBe(false);
  });
  it('seeds unconfigured API sources and disabled tool bindings', async () => {
    const { store, dir } = await setup();
    expect(store.listProviders()).toHaveLength(9);
    expect(store.listProviders().map(provider => provider.presetId)).toEqual(['openai', 'gemini', 'opencode', 'opencode-go', 'anthropic', 'deepseek', 'volcengine-agent', 'volcengine-token', 'qwen-token']);
    expect(store.listProviders().every(p => !p.hasSecret && p.authStatus === 'missing')).toBe(true);
    expect(store.listModels()).toEqual([]);
    expect(store.listBindings()).toHaveLength(8);
    expect(store.listBindings().map(binding => binding.id)).toEqual(['codex', 'opencode', 'opencode-desktop', 'vscode', 'copilot', 'copilot-cli', 'claude-code', 'junie']);
    expect(store.listBindings().every(b => !b.enabled && b.modelIds.length === 0 && !b.defaultModelId)).toBe(true);
    expect(readFileSync(join(dir, 'modeldock.sqlite')).subarray(0, 16).toString()).toBe('SQLite format 3\0');
  });

  it('persists models, bindings, keys and encoded secrets across process-like reopen without exposing snapshots', async () => {
    const { store, dir, codec } = await setup();
    const p = store.saveProvider({ name: 'Mock', kind: 'openai-compatible', baseUrl: 'https://api.example.test/v1', enabled: true, apiKey: 'private-api-key-test' });
    const m = store.saveModel(model(p.id));
    const binding = store.listBindings().find(b => b.id === 'opencode')!;
    store.saveBinding({ ...binding, enabled: true, providerIds: undefined, modelIds: [m.id], defaultModelId: m.id });
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    expect(reopened.getSecret(p.id)?.apiKey).toBe('private-api-key-test');
    expect(reopened.listBindings().find(b => b.id === 'opencode')?.defaultModelId).toBe(m.id);
    expect(JSON.stringify(reopened.listProviders())).not.toContain('private-api-key-test');
    expect(readFileSync(join(dir, 'modeldock.sqlite')).toString()).not.toContain('private-api-key-test');
  });

  it('enforces aliases, provider references and binding model existence, then cascades deletion safely', async () => {
    const { store } = await setup();
    const p = store.saveProvider({ name: 'P', kind: 'openai-compatible', baseUrl: 'https://api.example.test', enabled: true });
    const first = store.saveModel(model(p.id));
    expect(() => store.saveModel(model(p.id))).toThrow(/别名/);
    expect(() => store.saveModel(model('missing', 'other'))).toThrow(/供应商/);
    const binding = store.listBindings().find(item => item.id === 'opencode')!;
    expect(() => store.saveBinding({ ...binding, modelIds: ['missing'] })).toThrow(/不存在/);
    expect(() => store.saveBinding({ ...binding, defaultModelId: first.id })).toThrow(/默认/);
    store.saveBinding({ ...binding, mode: 'direct', enabled: true, providerIds: undefined, modelIds: [first.id], defaultModelId: first.id });
    store.setSecret(p.id, { apiKey: 'test-token' });
    store.deleteProvider(p.id);
    expect(store.listModels()).toEqual([]);
    expect(store.getSecret(p.id)).toBeUndefined();
    expect(store.listBindings().find(item => item.id === 'opencode')!.modelIds).toEqual([]);
    expect(store.listBindings().find(item => item.id === 'opencode')!.defaultModelId).toBe('');
  });

  it('does not resurrect providers deliberately deleted by the user', async () => {
    const { store, dir, codec } = await setup();
    for (const p of store.listProviders()) store.deleteProvider(p.id);
    store.close();
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    expect(reopened.listProviders()).toEqual([]);
  });

  it('stores same-named models from different sources with stable distinct routes and duplicate display names', async () => {
    const { store } = await setup();
    const a = store.saveProvider({ name: 'First Plan', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const b = store.saveProvider({ name: 'Second Plan', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    const first = store.saveModel({ ...model(a.id, 'glm-5.3'), upstreamId: 'glm-5.3', displayName: 'glm-5.3' });
    const second = store.saveModel({ ...model(b.id, 'glm-5.3'), upstreamId: 'glm-5.3', displayName: 'glm-5.3' });
    expect(first.alias).toBe('glm-5.3');
    expect(second.alias).toBe(`${b.id}/glm-5.3`);
    expect(store.listModels().map(value => value.displayName)).toEqual(['glm-5.3', 'glm-5.3']);
    store.saveProvider({ ...b, name: 'Renamed Plan' });
    expect(store.listModels().find(value => value.id === second.id)?.alias).toBe(second.alias);
    expect(() => store.saveModel(model(b.id, 'glm-5.3'))).toThrow('同一供应商');
    expect(() => store.saveModel(model(b.id, second.alias))).toThrow('同一供应商');
  });

  it('preserves an old qualified route on local-name edit after removal of the bare route', async () => {
    const { store } = await setup();
    const a = store.saveProvider({ name: 'First', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const b = store.saveProvider({ name: 'Second', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    store.saveModel(model(a.id, 'glm'));
    const second = store.saveModel(model(b.id, 'glm'));
    const binding = store.listBindings().find(item => item.id === 'opencode')!;
    store.saveBinding({ ...binding, mode: 'direct', enabled: true, providerIds: [b.id], defaultModelId: second.id });
    store.deleteProvider(a.id);
    const edited = store.saveModel({ ...second, alias: 'glm', displayName: 'Edited name' });
    expect(edited.alias).toBe(second.alias);
    expect(store.listBindings().find(item => item.id === 'opencode')!.defaultModelId).toBe(second.id);
  });

  it('rolls back a batch whose repeated local name resolves to a same-source duplicate', async () => {
    const { store } = await setup();
    const a = store.saveProvider({ name: 'First', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const b = store.saveProvider({ name: 'Second', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    const existing = store.saveModel(model(a.id, 'glm'));
    expect(() => store.saveModels([model(b.id, 'glm'), { ...model(b.id, 'glm'), upstreamId: 'different-upstream' }])).toThrow('同一供应商');
    expect(store.listModels()).toEqual([existing]);
  });

  it('handles a namespace already occupied by a different source without allowing a repeated same-source save', async () => {
    const { store } = await setup();
    const a = store.saveProvider({ name: 'First', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const b = store.saveProvider({ name: 'Second', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    store.saveModel(model(a.id, 'glm'));
    store.saveModel(model(a.id, `${b.id}/glm`));
    expect(store.saveModel(model(b.id, 'glm')).alias).toBe(`${b.id}/glm-2`);
    expect(() => store.saveModel(model(b.id, 'glm'))).toThrow('同一供应商');
  });

  it('can persist and edit long namespaced routes without renaming existing models during reopen', async () => {
    const { store, dir, codec } = await setup();
    const a = store.saveProvider({ name: 'First', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const b = store.saveProvider({ name: 'Second', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    const name = 'a'.repeat(200);
    store.saveModel(model(a.id, name));
    const namespaced = store.saveModel(model(b.id, name));
    expect(namespaced.alias).toBe(`${b.id}/${name}`);
    store.close();
    const reopened = await Store.create(dir, codec); stores.push(reopened);
    expect(reopened.listModels().find(value => value.id === namespaced.id)?.alias).toBe(namespaced.alias);
    expect(reopened.saveModel({ ...namespaced, alias: name, displayName: 'Edited' }).alias).toBe(namespaced.alias);
  });

  it('rejects credential URLs, insecure remote URLs', async () => {
    const { store } = await setup();
    const input = { name: 'Unsafe', kind: 'openai-compatible' as const, enabled: true };
    for (const baseUrl of ['http://remote.example/v1', 'https://user:secret@example.test', 'https://example.test?key=secret']) expect(() => store.saveProvider({ ...input, baseUrl })).toThrow();
    expect(store.saveProvider({ ...input, baseUrl: 'http://127.0.0.1:28282/v1' }).baseUrl).toBe('http://127.0.0.1:28282/v1');
  });

  it('allows incomplete preset/custom drafts, but rejects unknown presets and kind mismatches', async () => {
    const { store } = await setup();
    const draft = store.saveProvider({ name: 'Token draft', kind: 'openai-compatible', presetId: 'volcengine-token', baseUrl: '', enabled: true, apiKey: 'draft-key' });
    expect(draft.baseUrl).toBe(''); expect(draft.presetId).toBe('volcengine-token');
    expect(store.saveProvider({ name: 'Custom draft', kind: 'openai-compatible', presetId: 'custom', baseUrl: '', enabled: false }).presetId).toBe('custom');
    expect(() => store.saveProvider({ name: 'Wrong', kind: 'codex' as never, presetId: 'deepseek', baseUrl: '', enabled: true })).toThrow(/类型|预设/);
    expect(() => store.saveProvider({ name: 'Unknown', kind: 'openai-compatible', presetId: 'unknown' as never, baseUrl: '', enabled: true })).toThrow(/类型|预设/);
  });

  it('removes a provider atomically then restores its exact encrypted secret, models, auth metadata and affected bindings', async () => {
    const { store, codec } = await setup();
    const source = store.saveProvider({ name: 'Remove fixture', kind: 'openai-compatible', baseUrl: 'https://remove.example.test/v1', apiKey: 'PRIVATE_REMOVE_KEY', enabled: true });
    const other = store.saveProvider({ name: 'Keep fixture', kind: 'openai-compatible', baseUrl: 'https://keep.example.test/v1', enabled: true });
    const selected = store.saveModel({ ...model(source.id, 'remove/a'), wireApi: 'responses' }), second = store.saveModel(model(source.id, 'remove/b')), kept = store.saveModel(model(other.id, 'keep/a'));
    const claudeModel = store.saveModel({ ...model(source.id, 'remove/claude'), wireApi: 'messages' });
    for (const binding of store.listBindings()) store.saveBinding({ ...binding, enabled: true, mode: 'direct', providerIds: ['codex', 'claude-code'].includes(binding.id) ? [source.id] : [source.id, other.id], modelIds: binding.id === 'opencode' ? [selected.id] : [], defaultModelId: binding.id === 'claude-code' ? claudeModel.id : selected.id, note: 'original binding metadata' });
    store.setManagedState(`auth-metadata:${source.id}`, { identity: 'SYNTHETIC_ACCOUNT_ID' }); store.setManagedState(`auth-usage:${source.id}`, { status: 'ready', remaining: 72 });
    const beforeProvider = store.getProvider(source.id), beforeModels = store.listModels(), beforeBindings = store.listBindings(), beforeSecret = store.getSecret(source.id);
    const checkpoint = store.beginProviderRemoval(source.id);
    expect(new Set(checkpoint.affectedToolIds)).toEqual(new Set(['codex', 'opencode', 'opencode-desktop', 'vscode', 'copilot', 'copilot-cli', 'claude-code', 'junie']));
    expect(checkpoint.beforeBindings).toEqual(beforeBindings); expect(checkpoint.afterBindings.every(binding => !binding.providerIds?.includes(source.id))).toBe(true);
    expect(store.getProvider(source.id)).toBeUndefined(); expect(store.getSecret(source.id)).toBeUndefined(); expect(store.listModels().map(model => model.id)).toEqual([kept.id]);
    expect(store.getManagedState(`auth-metadata:${source.id}`, null)).toBeNull(); expect(store.getManagedState(`auth-usage:${source.id}`, null)).toBeNull();
    expect(JSON.stringify(checkpoint)).not.toContain('PRIVATE_REMOVE_KEY'); expect(readFileSync(checkpoint.backupPath, 'utf8')).not.toContain('PRIVATE_REMOVE_KEY');
    const backup = JSON.parse(codec.decrypt(readFileSync(checkpoint.backupPath, 'utf8'))); expect(backup.secret.ciphertext.startsWith('test:')).toBe(true); expect(backup.models.map((entry: any) => entry.id).sort()).toEqual([selected.id, second.id, claudeModel.id].sort());
    // These writes complete while an orchestrator could be awaiting a client;
    // they demonstrate no transaction is held across that asynchronous phase.
    store.saveProvider({ ...other, name: 'Kept and edited' });
    store.restoreProviderRemoval(checkpoint);
    expect(store.getProvider(source.id)).toEqual(beforeProvider); expect(store.getSecret(source.id)).toEqual(beforeSecret); expect(store.listModels()).toEqual(beforeModels);
    expect(store.listBindings()).toEqual(beforeBindings); expect(store.getManagedState(`auth-metadata:${source.id}`, null)).toEqual({ identity: 'SYNTHETIC_ACCOUNT_ID' }); expect(store.getManagedState(`auth-usage:${source.id}`, null)).toEqual({ status: 'ready', remaining: 72 });
    expect(store.getProvider(other.id)?.name).toBe('Kept and edited');
    expect(() => store.restoreProviderRemoval(checkpoint)).toThrow('记录无效或已结束');
  });
  it('rejects restoring over a newly edited affected binding instead of overwriting it', async () => {
    const { store } = await setup();
    const source = store.saveProvider({ name: 'A', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true });
    const other = store.saveProvider({ name: 'B', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    const a = store.saveModel(model(source.id, 'checkpoint-a')), b = store.saveModel(model(other.id, 'checkpoint-b'));
    const current = store.listBindings().find(binding => binding.id === 'vscode')!;
    store.saveBinding({ ...current, mode: 'direct', enabled: true, providerIds: [source.id, other.id], defaultModelId: a.id });
    const checkpoint = store.beginProviderRemoval(source.id), changed = { ...store.listBindings().find(binding => binding.id === 'vscode')!, defaultModelId: b.id, note: 'new user choice' };
    store.saveBinding(changed);
    expect(() => store.restoreProviderRemoval(checkpoint)).toThrow('工具的选择已变化');
    expect(store.listBindings().find(binding => binding.id === 'vscode')).toEqual(changed); expect(store.getProvider(source.id)).toBeUndefined(); expect(existsSync(checkpoint.backupPath)).toBe(true);
  });
  it('rejects new alias occupancy and late auth metadata without clobbering either', async () => {
    const { store } = await setup();
    const source = store.saveProvider({ name: 'A', kind: 'openai-compatible', baseUrl: 'https://a.example.test', enabled: true }), other = store.saveProvider({ name: 'B', kind: 'openai-compatible', baseUrl: 'https://b.example.test', enabled: true });
    const a = store.saveModel(model(source.id, 'checkpoint-reused-alias'));
    const checkpoint = store.beginProviderRemoval(source.id);
    const added = store.saveModel(model(other.id, a.alias));
    expect(() => store.restoreProviderRemoval(checkpoint)).toThrow('其他来源使用'); expect(store.listModels()).toEqual([added]);
    store.deleteModel(added.id); store.setManagedState(`auth-usage:${source.id}`, { late: true });
    expect(() => store.restoreProviderRemoval(checkpoint)).toThrow('数据已变化'); expect(store.getManagedState(`auth-usage:${source.id}`, null)).toEqual({ late: true });
  });
  it('does not expose raw rows and rejects forged or finished removal handles', async () => {
    const { store } = await setup();
    const source = store.saveProvider({ name: 'A', kind: 'openai-compatible', baseUrl: 'https://a.example.test', apiKey: 'PRIVATE_REMOVAL_HANDLE_KEY', enabled: true });
    const checkpoint = store.beginProviderRemoval(source.id);
    expect(Object.keys(checkpoint).sort()).toEqual(['affectedToolIds', 'afterBindings', 'backupPath', 'beforeBindings', 'id', 'providerId']);
    expect(() => store.restoreProviderRemoval({ ...checkpoint, providerId: 'other-source' })).toThrow('记录无效');
    store.finishProviderRemoval(checkpoint); expect(() => store.restoreProviderRemoval(checkpoint)).toThrow('记录无效或已结束'); expect(existsSync(checkpoint.backupPath)).toBe(true);
  });
  it('does not widen a legacy explicit model filter when its last model is removed', async () => {
    const { store } = await setup();
    const p = store.saveProvider({ name: 'P', kind: 'openai-compatible', baseUrl: 'https://p.example.test', enabled: true });
    const selected = store.saveModel(model(p.id, 'selected')); store.saveModel(model(p.id, 'unselected'));
    const binding = store.listBindings().find(b => b.id === 'opencode')!;
    store.saveBinding({ ...binding, enabled: true, providerIds: undefined, modelIds: [selected.id], defaultModelId: selected.id });
    store.deleteModel(selected.id);
    const cleaned = store.listBindings().find(b => b.id === 'opencode')!;
    expect(cleaned.enabled).toBe(false); expect(cleaned.modelIds).toEqual([]); expect(cleaned.defaultModelId).toBe('');
  });

});

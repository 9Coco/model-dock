import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync, readdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseJsonc, type ParseError } from 'jsonc-parser';
import { parse as parseToml } from '@iarna/toml';
import { buildConfig, buildCopilotDesktopPlan, applyConfig, connectionKey, vsCodeModelConfig } from '../src/main/adapters';
import type { Model, Provider, ToolBinding } from '../src/shared/types';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const models: Model[] = [{ id: 'model-one', providerId: 'provider-one', upstreamId: 'upstream-model', alias: 'dock-model', displayName: '测试模型', wireApi: 'responses', contextWindow: 64000, tools: true, vision: false, enabled: true }];
const store = {
  createManagedBackup: vi.fn((_kind: string, _value: unknown) => 'fixture.enc'),
  listModels: () => models,
  listBindings: () => ['vscode', 'codex', 'copilot', 'opencode'].map(id => ({ id, name: id, enabled: true, modelIds: ['model-one'], defaultModelId: 'model-one', note: '', ...(id === 'vscode' ? { vscodeSyncScope: 'managed' } : {}) } as ToolBinding)),
  listProviders: (): Provider[] => [{ id: 'provider-one', name: 'Direct API', kind: 'openai-compatible', baseUrl: 'https://api.test/v1', enabled: true, hasSecret: true, authStatus: 'ready', note: '' }],
  getSecret: () => ({ apiKey: 'synthetic-upstream' }),
};
function nativeFixture(ids = ['provider-a', 'provider-b']) {
  const providers: Provider[] = [
    { id: 'provider-a', name: 'API 套餐 A', kind: 'openai-compatible', baseUrl: 'https://api-a.test/v1/', enabled: true, hasSecret: true, authStatus: 'ready', note: '' },
    { id: 'provider-b', name: 'API 套餐 B', kind: 'openai-compatible', baseUrl: 'https://api-b.test/coding/v3', enabled: true, hasSecret: true, authStatus: 'ready', note: '' },
  ];
  const catalog: Model[] = providers.map((provider, index) => ({ ...models[0], id: `native-${index}`, providerId: provider.id, upstreamId: 'shared-upstream', alias: index === 0 ? 'shared-upstream' : `${provider.id}/shared-upstream`, displayName: '同名模型' }));
  const getSecret = vi.fn((id: string) => ({ apiKey: `SYNTHETIC_KEY_${id}`, accessToken: 'PRIVATE_OAUTH_ACCESS', refreshToken: 'PRIVATE_OAUTH_REFRESH' }));
  return { ...store, providers, catalog, getSecret, listModels: () => catalog, listProviders: () => providers,
    getProvider: (id: string) => providers.find(provider => provider.id === id),
    listBindings: () => store.listBindings().map(binding => ({ ...binding, enabled: ids.length > 0, mode: 'direct' as const, providerIds: ids, modelIds: [], defaultModelId: 'native-1' })),
  };
}
describe('tool adapters', () => {
  it('exports the full GPT-6.3 Astra context, five efforts and native Responses ID across clients', () => {
    const f = nativeFixture(['provider-a']);
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
    const model = f.catalog[0] = { ...f.catalog[0], upstreamId: 'gpt-6.3-astra', wireApi: 'responses', contextWindow: 1050000,
      maxInputTokens: 922000, maxOutputTokens: 128000, tools: true, vision: true, thinking: true, reasoningEfforts: [...levels], defaultReasoningEffort: 'high' };
    const preview = JSON.parse(buildConfig(f, 'vscode').content)[0].models[0];
    expect(preview).toMatchObject({ id: model.upstreamId, contextWindow: 1050000, maxOutputTokens: 128000, supportsReasoningEffort: levels,
      apiType: 'responses', reasoningEffortFormat: 'responses', defaultReasoningEffort: 'high', url: 'https://api-a.test/v1/responses' });
    expect(f.getSecret).not.toHaveBeenCalled();
    const root = mkdtempSync(join(tmpdir(), 'modeldock-astra-')); roots.push(root);
    const path = applyConfig(f, 'vscode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(path, 'utf8'))[0].models[0]).toEqual({ ...preview, requestHeaders: { authorization: 'Bearer SYNTHETIC_KEY_provider-a' } });
    expect(buildCopilotDesktopPlan(f).providers[0].models[0]).toMatchObject({ wireModel: model.upstreamId, wireApi: 'responses',
      contextWindow: 922000, maxOutputTokens: 128000, supportedReasoningEfforts: levels });
    const openCode = JSON.parse(buildConfig(f, 'opencode').content).providers['modeldock-provider-a'].models[model.upstreamId];
    expect(openCode).toMatchObject({ limit: { context: 1050000, input: 922000, output: 128000 }, settings: { reasoningEffort: 'high' },
      variants: levels.map(id => ({ id, settings: { reasoningEffort: id } })) });
  });
  it.each(['api-key', 'bearer'] as const)('supports native VS Code Messages %s without rewriting OpenAI or sending duplicate credentials', messagesAuth => {
    const f = nativeFixture(['provider-a']);
    f.providers[0].claudeBaseUrl = 'https://messages.test/anthropic/v1';
    f.providers[0].messagesAuth = messagesAuth;
    f.catalog[0] = { ...f.catalog[0], wireApi: 'messages', adaptiveThinking: true, minThinkingBudget: 1024, maxThinkingBudget: 32768,
      reasoningEfforts: ['low', 'medium', 'high'] };
    const row = JSON.parse(buildConfig(f, 'vscode', true).content)[0].models[0];
    expect(row).toMatchObject({ apiType: 'messages', url: 'https://messages.test/anthropic/v1/messages', adaptiveThinking: true,
      minThinkingBudget: 1024, maxThinkingBudget: 32768, reasoningEffortFormat: 'messages' });
    expect(row.requestHeaders).toEqual(messagesAuth === 'api-key' ? { 'x-api-key': 'SYNTHETIC_KEY_provider-a' } : { authorization: 'Bearer SYNTHETIC_KEY_provider-a' });
    expect(f.providers[0].baseUrl).toBe('https://api-a.test/v1/');
  });
  it.each([undefined, [], ['other', 'modeldock-stale']].map(enabled => ({ enabled })))('merges OpenCode 2.x providers preserving existing visibility rules %j', ({ enabled }) => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-allowlist-')); roots.push(root);
    const file = join(root, '.config', 'opencode', 'opencode.json');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ provider: { modeldock: { options: { apiKey: 'removed' } } },
      providers: { foreign: { name: 'Owned by user' }, 'modeldock-stale': {} }, enabled_providers: enabled }));
    const apply = (ids: string[]) => {
      applyConfig(nativeFixture(ids), 'opencode', root, join(root, 'backups'), root);
      return parseJsonc(readFileSync(file, 'utf8'));
    };
    const added = apply(['provider-a']);
    expect(added.provider.modeldock).toBeUndefined();
    expect(Object.keys(added.providers)).toEqual(['foreign', 'modeldock-provider-a']);
    expect(added.enabled_providers).toEqual(enabled ? [...(enabled.includes('other') ? ['other'] : []), 'modeldock-provider-a'] : undefined);
    writeFileSync(file, JSON.stringify({ ...added, model: { providerID: 'modeldock-provider-a', model: 'shared-upstream' } }));
    const cleared = apply([]);
    expect(cleared.enabled_providers).toEqual(enabled?.includes('other') ? ['other'] : undefined);
    expect(cleared.providers).toEqual({ foreign: { name: 'Owned by user' } });
    expect(cleared.model).toBeUndefined();
  });

  it('resyncs official DeepSeek through Chat Completions in VS Code', () => {
    const f = nativeFixture(['provider-a', 'provider-b']);
    f.providers[0].baseUrl = 'https://api.deepseek.com/v1/';
    f.catalog[0] = { ...f.catalog[0], upstreamId: 'deepseek-flash', alias: 'flash-local', thinking: true,
      reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' };
    f.catalog[1] = { ...f.catalog[1], upstreamId: 'deepseek-flash', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' };
    f.catalog.push({ ...f.catalog[0], id: 'deepseek-pro', upstreamId: 'deepseek-v4-pro', alias: 'pro-local' });
    const root = mkdtempSync(join(tmpdir(), 'modeldock-vscode-deepseek-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify([
      { vendor: 'customendpoint', name: 'ModelDock · API 套餐 A', models: [{ id: 'deepseek-flash', supportsReasoningEffort: ['high'] }] },
      { vendor: 'customendpoint', name: 'Personal', models: [{ id: 'personal-model' }] },
    ]));
    const compatibility = { apiType: 'chat-completions', thinking: true, supportsReasoningEffort: ['low', 'high', 'max'],
      defaultReasoningEffort: 'high', reasoningEffortFormat: 'chat-completions', toolCalling: true };
    expect(buildConfig(f, 'vscode').instructions).toContain('在新聊天中选择该模型');
    applyConfig(f, 'vscode', root, join(root, 'backups'), root);
    const [personal, official, other] = JSON.parse(readFileSync(target, 'utf8'));
    expect(personal.name).toBe('Personal');
    expect(official.models).toMatchObject(['deepseek-flash', 'deepseek-v4-pro'].map(id => ({ ...compatibility, id,
      url: 'https://api.deepseek.com/v1/chat/completions', requestHeaders: { authorization: 'Bearer SYNTHETIC_KEY_provider-a' } })));
    expect(other.models[0]).toMatchObject({ id: 'deepseek-flash', apiType: 'responses', supportsReasoningEffort: ['high'], defaultReasoningEffort: 'high' });
    expect(other.models[0]).not.toHaveProperty('statefulResponses');

    expect(vsCodeModelConfig({ ...f.catalog[0], wireApi: 'chat-completions' }, 'https://api.deepseek.com', 'fixture', f.providers[0]))
      .toMatchObject({ supportsReasoningEffort: ['low', 'high', 'max'], defaultReasoningEffort: 'high', reasoningEffortFormat: 'chat-completions' });
    expect(f.catalog[0]).toMatchObject({ reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'high' });
  });

  it.each(['chat-completions', 'responses'] as const)('exports saved user levels using the current %s format without mutating stale metadata', wireApi => {
    const configured: Model = { ...models[0], wireApi, thinking: true, reasoningEfforts: ['minimal', 'medium', 'xhigh'], defaultReasoningEffort: 'medium', reasoningEffortFormat: wireApi === 'responses' ? 'chat-completions' : 'responses' };
    const before = structuredClone(configured);
    const output = vsCodeModelConfig(configured, 'https://synthetic.example/v1', 'SYNTHETIC_ONLY');
    expect(output).toMatchObject({ apiType: wireApi, supportsReasoningEffort: ['minimal', 'medium', 'xhigh'], defaultReasoningEffort: 'medium', reasoningEffortFormat: wireApi });
    expect(configured).toEqual(before);
  });
  it('preserves configured large output budgets and a separate smaller input cap across supported clients', () => {
    const configured: Model = { ...models[0], contextWindow: 1050000, maxInputTokens: 900000, maxOutputTokens: 128000, thinking: true,
      reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], reasoningEffortFormat: 'responses' };
    const configuredStore = { ...store, listModels: () => [configured] };
    const vscode = JSON.parse(buildConfig(configuredStore, 'vscode').content)[0].models[0];
    expect(vscode).toMatchObject({ maxInputTokens: 900000, maxOutputTokens: 128000, thinking: true, reasoningEffortFormat: 'responses' });
    expect(vscode).not.toHaveProperty('contextWindow');
    expect(buildCopilotDesktopPlan(configuredStore).providers[0].models[0]).toMatchObject({ contextWindow: 900000, maxOutputTokens: 128000 });
    expect(JSON.parse(buildConfig(configuredStore, 'opencode').content).providers['modeldock-provider-one'].models['upstream-model'].limit).toEqual({ context: 1050000, input: 900000, output: 128000 });
    expect(configured.maxOutputTokens).toBe(128000); expect(configured.maxInputTokens).toBe(900000);
  });
  it('caps configured output against the actual context and preserves the legacy budget for zero or missing limits', () => {
    const catalog: Model[] = [{ ...models[0], contextWindow: 100000, maxOutputTokens: 120000, maxInputTokens: 200000 },
      { ...models[0], id: 'zero', alias: 'zero-budget', maxOutputTokens: 0, maxInputTokens: 0 }];
    const configuredStore = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id) })) };
    const rows = JSON.parse(buildConfig(configuredStore, 'vscode').content)[0].models;
    expect(rows[0]).toMatchObject({ contextWindow: 100000, maxOutputTokens: 99999 });
    expect(rows[1]).toMatchObject({ contextWindow: 64000, maxOutputTokens: 16000 }); expect(rows[1]).not.toHaveProperty('maxInputTokens');
    const plan = buildCopilotDesktopPlan(configuredStore);
    expect(plan.providers[0].models[0]).toMatchObject({ contextWindow: 1, maxOutputTokens: 99999 });
  });
  it('writes OpenCode to the explicit XDG config root and preserves the unused default configuration', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-xdg-')); roots.push(root);
    const configHome = join(root, 'custom-config'), defaultTarget = join(root, '.config', 'opencode', 'opencode.json');
    mkdirSync(dirname(defaultTarget), { recursive: true }); writeFileSync(defaultTarget, '{"keep":"default"}');
    const target = applyConfig(store, 'opencode', root, join(root, 'backups'), root, { configHome });
    expect(target).toBe(join(configHome, 'opencode', 'opencode.json'));
    expect(parseJsonc(readFileSync(target, 'utf8')).providers['modeldock-provider-one']).toBeDefined();
    expect(readFileSync(defaultTarget, 'utf8')).toBe('{"keep":"default"}');
  });
  it('exports independent Copilot prompt and output limits even without a total context', () => {
    const catalog: Model[] = [
      { ...models[0], contextWindow: 0, maxInputTokens: 128000, maxOutputTokens: 64000, vision: true },
      { ...models[0], id: 'output', alias: 'output', contextWindow: 0, maxOutputTokens: 96000 },
      { ...models[0], id: 'input', alias: 'input', contextWindow: 0, maxInputTokens: 90000 },
    ];
    const selected = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id) })) };
    expect(buildCopilotDesktopPlan(selected).providers[0].models).toMatchObject([
      { contextWindow: 128000, maxOutputTokens: 64000, supportsVision: true },
      { contextWindow: 0, maxOutputTokens: 96000, supportsVision: false },
      { contextWindow: 90000, maxOutputTokens: 4096, supportsVision: false },
    ]);
  });
  it('uses nonzero client budgets for unknown contexts without changing known models or explicit tool preferences', () => {
    const catalog: Model[] = [models[0], { ...models[0], id: 'unknown', alias: 'unknown-model', upstreamId: 'unknown-upstream', contextWindow: 0, tools: false }];
    const snapshot = structuredClone(catalog);
    const unknownStore = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id) })),
    };
    const vscode = buildConfig(unknownStore, 'vscode');
    expect(JSON.parse(vscode.content)[0].models).toMatchObject([
      { id: 'upstream-model', contextWindow: 64000, maxOutputTokens: 16000, toolCalling: true },
      { id: 'unknown-upstream', contextWindow: 32768, maxOutputTokens: 4096, toolCalling: false },
    ]);
    const opencode = buildConfig(unknownStore, 'opencode');
    expect(JSON.parse(opencode.content).providers['modeldock-provider-one'].models).toMatchObject({
      'upstream-model': { limit: { context: 64000, output: 16000 }, capabilities: { tools: true } },
      'unknown-upstream': { limit: { context: 32768, output: 4096 }, capabilities: { tools: false } },
    });
    for (const preview of [vscode, opencode]) {
      expect(preview.instructions).toContain('32K（32768）上下文 / 4K（4096）输出');
      expect(preview.instructions).toContain('不是上游模型规格');
      expect(preview.instructions).toContain('模型编辑');
    }
    expect(buildConfig(store, 'vscode').instructions).not.toContain('客户端配置预算');
    expect(catalog).toEqual(snapshot);
  });
  it('omits optional unknown Codex context while keeping known context and existing settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const catalog: Model[] = [models[0], { ...models[0], id: 'unknown', alias: 'unknown-model', contextWindow: 0, tools: false }];
    const unknownStore = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id) })),
    };
    mkdirSync(join(root, '.codex'));
    writeFileSync(join(root, '.codex', 'config.toml'), 'model_context_window = 48000\n[mcp_servers.keep]\ncommand="keep"\n');
    const target = applyConfig(unknownStore, 'codex', root, join(root, 'backups'), root);
    const existing = parseToml(readFileSync(target, 'utf8')) as any;
    expect(existing.model_context_window).toBe(48000);
    expect(existing.mcp_servers.keep.command).toBe('keep');
    const exported = JSON.parse(readFileSync(join(root, '.codex', 'modeldock-models.json'), 'utf8')).models;
    expect(exported[0].context_window).toBe(64000);
    expect(exported[1]).not.toHaveProperty('context_window');
    expect(exported[1].supports_parallel_tool_calls).toBe(false);
    expect(buildConfig(unknownStore, 'codex').instructions).toContain('省略可选上下文字段');
    expect(catalog[1].contextWindow).toBe(0);
  });
  it('emits client thinking levels only for models declaring supported levels', () => {
    const catalog: Model[] = [
      { ...models[0], id: 'reasoning', alias: 'reasoning-model', upstreamId: 'reasoning-model', reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' },
      { ...models[0], id: 'plain', alias: 'plain-model', upstreamId: 'plain-model' },
    ];
    const reasoningStore = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id), defaultModelId: 'reasoning' })),
    };
    const vscode = JSON.parse(buildConfig(reasoningStore, 'vscode').content)[0].models;
    expect(vscode.find((row: any) => row.id === 'reasoning-model')).toMatchObject({ supportsReasoningEffort: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' });
    expect(vscode.find((row: any) => row.id === 'plain-model')).not.toHaveProperty('supportsReasoningEffort');
    expect(vscode.find((row: any) => row.id === 'plain-model')).not.toHaveProperty('defaultReasoningEffort');
    const desktop = buildCopilotDesktopPlan(reasoningStore).providers[0].models;
    expect(desktop.find(row => row.modelId === 'reasoning-model')?.supportedReasoningEfforts).toEqual(['low', 'medium', 'high']);
    expect(desktop.find(row => row.modelId === 'plain-model')).not.toHaveProperty('supportedReasoningEfforts');
  });
  it('writes Codex thinking levels as described effort objects with a default level', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const catalog: Model[] = [
      { ...models[0], reasoningEfforts: ['minimal', 'low', 'medium'], defaultReasoningEffort: 'low' },
      { ...models[0], id: 'plain', alias: 'plain-model', upstreamId: 'plain-model' },
    ];
    const reasoningStore = { ...store, listModels: () => catalog,
      listBindings: () => store.listBindings().map(binding => ({ ...binding, modelIds: catalog.map(model => model.id) })),
    };
    mkdirSync(join(root, '.codex'));
    applyConfig(reasoningStore, 'codex', root, join(root, 'backups'), root);
    const exported = JSON.parse(readFileSync(join(root, '.codex', 'modeldock-models.json'), 'utf8')).models;
    expect(exported[0].supported_reasoning_levels).toEqual([
      { effort: 'minimal', description: 'Minimal reasoning effort' },
      { effort: 'low', description: 'Fast responses with lighter reasoning' },
      { effort: 'medium', description: 'Balances speed and reasoning depth' },
    ]);
    expect(exported[0].default_reasoning_level).toBe('low');
    expect(exported[1].supported_reasoning_levels).toEqual([]);
    expect(exported[1].default_reasoning_level).toBeNull();
  });
  it('applies unknown-context client budgets while retaining comments and other provider budgets', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const unknownStore = { ...store, listModels: () => [{ ...models[0], contextWindow: 0, tools: false }] };
    const target = join(root, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(join(root, '.config', 'opencode'), { recursive: true });
    const otherProvider = { npm: 'other-sdk', models: { backup: { limit: { context: 262144, output: 8192 }, capabilities: { tools: false } } } };
    writeFileSync(target, '{\n// preserve budget comment\n"provider":{"other":' + JSON.stringify(otherProvider) + '},"mcp":{"keep":{"command":["keep"]}}\n}');
    applyConfig(unknownStore, 'opencode', root, join(root, 'backups'), root);
    const content = readFileSync(target, 'utf8'); const data = parseJsonc(content);
    expect(content).toContain('preserve budget comment');
    expect(data.provider.other).toEqual(otherProvider);
    expect(data.mcp.keep.command).toEqual(['keep']);
    expect(data.providers['modeldock-provider-one'].models['upstream-model']).toMatchObject({ limit: { context: 32768, output: 4096 }, capabilities: { tools: false } });
    expect(readdirSync(join(root, 'backups'))).toHaveLength(1);
  });
  it('preserves VS Code comments and other providers, creates a backup, and avoids duplicates', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(join(root, 'Code', 'User'), { recursive: true });
    writeFileSync(target, '[\n // keep this comment\n {"name":"Other","vendor":"openai","models":[]}\n]\n');
    applyConfig(store, 'vscode', root, join(root, 'backups'), root);
    applyConfig(store, 'vscode', root, join(root, 'backups'), root);
    const text = readFileSync(target, 'utf8');
    expect(text).toContain('keep this comment');
    const values = parseJsonc(text);
    expect(values.map((v: {name: string}) => v.name)).toEqual(['Other', 'ModelDock · Direct API']);
    expect(values[1].models[0].toolCalling).toBe(true);
    expect(store.createManagedBackup).toHaveBeenCalledWith('vscode-models', expect.objectContaining({ path: target }));
    expect(existsSync(join(dirname(target), 'settings.json'))).toBe(false);
  });
  it('keeps the VS Code model file intact when the secure backup fails or another program saves during backup', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-vscode-backup-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json');
    const original = '[{"vendor":"customendpoint","apiKey":"SYNTHETIC_PRIVATE_KEY","models":[]}]';
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, original);
    const sync = (createManagedBackup: () => string) => applyConfig({ ...store, createManagedBackup }, 'vscode', root, join(root, 'backups'), root);
    expect(() => sync(() => { throw new Error('backup unavailable'); })).toThrow('backup unavailable');
    expect(readFileSync(target, 'utf8')).toBe(original);
    const external = '// externally changed\n[]';
    expect(() => sync(() => { writeFileSync(target, external); return 'fixture.enc'; })).toThrow('其他程序修改');
    expect(readFileSync(target, 'utf8')).toBe(external);
    expect(existsSync(join(root, 'backups'))).toBe(false);
  });
  it('merges Codex settings without changing auth and MCP values', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    mkdirSync(join(root, '.codex')); writeFileSync(join(root, '.codex', 'auth.json'), 'keep-auth');
    writeFileSync(join(root, '.codex', 'config.toml'), 'model = "old"\n[mcp_servers.keep]\ncommand = "keep"\n[model_providers.other]\nname="Other"\n');
    const target = applyConfig(store, 'codex', root, join(root, 'backups'), root);
    const value = parseToml(readFileSync(target, 'utf8')) as any;
    expect(value.mcp_servers.keep.command).toBe('keep');
    expect(value.model_providers.other.name).toBe('Other');
    expect(value.model_provider).toBe('modeldock');
    expect(readFileSync(join(root, '.codex', 'auth.json'), 'utf8')).toBe('keep-auth');
    const catalog = JSON.parse(readFileSync(join(root, '.codex', 'modeldock-models.json'), 'utf8'));
    expect(catalog.models[0].shell_type).toBe('unified_exec');
    expect(catalog.models[0].base_instructions).toBeTruthy();
    expect(catalog.models[0].truncation_policy).toEqual({ mode: 'tokens', limit: 10000 });
  });
  it('refuses malformed existing configuration without changing it', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(join(root, 'Code', 'User'), { recursive: true });
    writeFileSync(target, '{invalid');
    expect(() => applyConfig(store, 'vscode', root, join(root, 'backups'), root)).toThrow();
    expect(readFileSync(target, 'utf8')).toBe('{invalid');
  });
  it('merges OpenCode JSONC preserving other providers and MCP settings', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, '.config', 'opencode', 'opencode.jsonc');
    mkdirSync(join(root, '.config', 'opencode'), { recursive: true });
    writeFileSync(target, '{\n// retain me\n"provider":{"other":{"npm":"other-sdk"}},"mcp":{"keep":{"command":["keep"]}}\n}');
    applyConfig(store, 'opencode', root, join(root, 'backups'), root);
    const content = readFileSync(target, 'utf8'); const data = parseJsonc(content);
    expect(content).toContain('retain me');
    expect(data.provider.other.npm).toBe('other-sdk');
    expect(data.mcp.keep.command).toEqual(['keep']);
    expect(data.providers['modeldock-provider-one'].models['upstream-model'].package).toBe('@opencode/ai/providers/openai-compatible/responses');
    expect(data.model).toBe('modeldock-provider-one/upstream-model');
  });
  it('exports direct API connections with real upstream IDs and exposes keys only on explicit export/apply', () => {
    const provider: Provider = { id: 'provider-one', name: 'Direct API', kind: 'openai-compatible', baseUrl: 'https://upstream.test/v1', enabled: true, hasSecret: true, authStatus: 'ready', note: '' };
    const direct = { ...store, listProviders: () => [provider], getProvider: () => provider,
      getSecret: () => ({ apiKey: 'upstream-private-test-key' }),
      listBindings: () => store.listBindings().map(binding => ({ ...binding, mode: 'direct' as const, providerIds: [provider.id], modelIds: [] })),
    };
    const preview = buildConfig(direct, 'opencode');
    expect(preview.content).toContain('https://upstream.test/v1');
    expect(preview.content).toContain('upstream-model');
    expect(preview.content).not.toContain('dock-model');
    expect(preview.content).not.toContain('upstream-private-test-key');
    expect(buildConfig(direct, 'opencode', true).content).toContain('upstream-private-test-key');
    const codex = parseToml(buildConfig(direct, 'codex').content) as any;
    expect(codex.model).toBe('upstream-model');
    expect(codex.model_providers.modeldock.base_url).toBe('https://upstream.test/v1');
  });
  it('exports a single plan directly using the upstream ID and a qualified display name, without leaking aggregate IDs', () => {
    const providers: Provider[] = [
      { id: 'provider-a', name: '火山 Agent Plan', kind: 'openai-compatible', baseUrl: 'https://agent.test/v1', enabled: true, hasSecret: true, authStatus: 'ready', note: '' },
      { id: 'provider-b', name: '火山 Coding Plan', kind: 'openai-compatible', baseUrl: 'https://coding.test/v1', enabled: true, hasSecret: true, authStatus: 'ready', note: '' },
    ];
    const catalog: Model[] = providers.map((provider, index) => ({ ...models[0], id: `model-${index}`, providerId: provider.id, upstreamId: 'glm-5.3', alias: index === 0 ? 'glm-5.3' : `${provider.id}/glm-5.3`, displayName: 'glm-5.3' }));
    const direct = { ...store, listModels: () => catalog, listProviders: () => providers,
      getProvider: (id: string) => providers.find(provider => provider.id === id), getSecret: () => ({ apiKey: 'synthetic-only' }),
      listBindings: () => store.listBindings().map(binding => ({ ...binding, mode: 'direct' as const, providerIds: [providers[1].id], modelIds: [], defaultModelId: catalog[1].id })),
    };
    const expected = [{ id: 'glm-5.3', name: '火山 Coding Plan - glm-5.3' }];
    expect(JSON.parse(buildConfig(direct, 'vscode').content)[0].models).toMatchObject(expected);
    expect(JSON.parse(buildConfig(direct, 'copilot').content).providers[0]).toMatchObject({ name: '火山 Coding Plan', models: [{ modelId: 'glm-5.3', wireModel: 'glm-5.3', displayName: 'glm-5.3' }] });
    const opencode = JSON.parse(buildConfig(direct, 'opencode').content);
    expect(opencode.model).toBe('modeldock-provider-b/glm-5.3');
    expect(Object.keys(opencode.providers['modeldock-provider-b'].models)).toEqual(['glm-5.3']);
    expect(opencode.providers['modeldock-provider-b'].models['glm-5.3'].name).toBe(expected[0].name);
    for (const tool of ['vscode', 'copilot', 'opencode', 'codex'] as const) {
      const preview = buildConfig(direct, tool);
      expect(preview.content).toContain('https://coding.test/v1');
      expect(preview.content).not.toContain(JSON.stringify(catalog[1].alias));
      expect(preview.content).not.toContain('synthetic-only');
    }
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = applyConfig(direct, 'codex', root, join(root, 'backups'), root);
    expect((parseToml(readFileSync(target, 'utf8')) as any).model).toBe('glm-5.3');
    const companion = JSON.parse(readFileSync(join(root, '.codex', 'modeldock-models.json'), 'utf8')).models;
    expect(companion).toMatchObject([{ slug: 'glm-5.3', display_name: expected[0].name }]);
  });
  it('rejects a duplicate OpenCode model ID within one provider before overwriting a protocol', () => {
    const f = nativeFixture(['provider-a']);
    f.catalog.push({ ...f.catalog[0], id: 'other-wire', alias: 'chat', wireApi: 'chat-completions' });
    expect(() => buildConfig(f, 'opencode')).toThrow('模型 ID 重复');
  });
  it('uses distinct OpenCode namespaces for same upstream IDs, independent API keys, protocol SDKs and selected default', () => {
    const native = nativeFixture(); native.catalog[0].wireApi = 'chat-completions';
    const preview = JSON.parse(buildConfig(native, 'opencode').content);
    expect(Object.keys(preview.providers)).toEqual(['modeldock-provider-a', 'modeldock-provider-b']);
    expect(preview.model).toBe('modeldock-provider-b/shared-upstream');
    expect(preview.providers['modeldock-provider-a']).toMatchObject({ package: '@opencode/ai/providers/openai-compatible', settings: { baseURL: 'https://api-a.test/v1', apiKey: '__PROVIDER_API_KEY__' }, models: { 'shared-upstream': { package: '@opencode/ai/providers/openai-compatible' } } });
    expect(preview.providers['modeldock-provider-b']).toMatchObject({ package: '@opencode/ai/providers/openai-compatible/responses', settings: { baseURL: 'https://api-b.test/coding/v3' }, models: { 'shared-upstream': { package: '@opencode/ai/providers/openai-compatible/responses' } } });
    expect(native.getSecret).not.toHaveBeenCalled();
    const revealed = JSON.parse(buildConfig(native, 'opencode', true).content);
    expect(revealed.providers['modeldock-provider-a'].settings.apiKey).toBe('SYNTHETIC_KEY_provider-a'); expect(revealed.providers['modeldock-provider-b'].settings.apiKey).toBe('SYNTHETIC_KEY_provider-b');
    expect(JSON.stringify(revealed)).not.toContain('PRIVATE_OAUTH');
  });
  it('applies all VS Code groups with backups, retaining JSONC and foreign same-name vendors, then removes only managed groups on empty selection', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(dirname(target), { recursive: true });
    const foreign = { name: 'ModelDock', vendor: 'openai', apiKey: 'SYNTHETIC_FOREIGN', models: [] };
    const original = '[\n// keep unmanaged comment\n' + JSON.stringify(foreign) + ',\n' + JSON.stringify({ name: 'Other', vendor: 'customendpoint', models: [] }) + ',\n' + JSON.stringify({ name: 'ModelDock', vendor: 'customendpoint', models: [{ id: 'stale' }] }) + '\n]';
    writeFileSync(target, original);
    const settings = join(dirname(target), 'settings.json');
    const userSettings = '// custom settings\r\n{\r\n  "http.proxy": "http://localhost:3128", "extension.custom": true,\r\n}\r\n';
    writeFileSync(settings, userSettings);
    const native = nativeFixture();
    applyConfig(native, 'vscode', root, join(root, 'backups'), root);
    applyConfig(native, 'vscode', root, join(root, 'backups'), root);
    const configuredText = readFileSync(target, 'utf8'), configured = parseJsonc(configuredText);
    expect(configuredText).toContain('keep unmanaged comment'); expect(configured[0]).toEqual(foreign); expect(configured).toHaveLength(4);
    expect(configured.filter((row: any) => row.name.startsWith('ModelDock · '))).toHaveLength(2);
    expect(configuredText).not.toContain('PRIVATE_OAUTH');
    expect(store.createManagedBackup).toHaveBeenCalledWith('vscode-models', { version: 1, path: target, content: original });
    expect(existsSync(join(root, 'backups'))).toBe(false);
    applyConfig(nativeFixture([]), 'vscode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(target, 'utf8'))).toEqual([foreign, { name: 'Other', vendor: 'customendpoint', models: [] }]);
    expect(readFileSync(settings)).toEqual(Buffer.from(userSettings));
  });
  it.each(['selected'] as const)('synchronizes only the selected VS Code custom sources for scope %s with full original backup and preserves other vendors/comments', scope => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(dirname(target), { recursive: true });
    const foreign = { name: 'ModelDock', vendor: 'openai', models: [{ id: 'shared-upstream', name: 'Unrelated native model' }] };
    const legacy = [{ name: 'API 套餐 A', vendor: 'customendpoint', models: [{ id: 'shared-upstream', url: 'https://api-a.test/v1/responses' }] }, { name: '千问 Token Plan', vendor: 'customendpoint', models: [{ id: 'shared-upstream', url: 'https://qwen-legacy.test/v1/chat/completions' }] }, { name: 'Unknown custom source', vendor: 'customendpoint', models: [{ id: 'other', url: 'https://third-party.test/v1/responses' }] }];
    const original = '[\n// old custom model note stays\n' + [...legacy, foreign].map(row => JSON.stringify(row)).join(',\n') + '\n]'; writeFileSync(target, original);
    const native = nativeFixture(['provider-b']);
    const configured = { ...native, listBindings: () => native.listBindings().map(binding => binding.id === 'vscode' ? { ...binding, vscodeSyncScope: scope } : binding) };
    expect(buildConfig(configured, 'vscode').instructions).toContain('所有 customendpoint 分组');
    applyConfig(configured, 'vscode', root, join(root, 'backups'), root);
    const text = readFileSync(target, 'utf8'), values = parseJsonc(text);
    expect(values).toHaveLength(2); expect(values[0]).toEqual(foreign);
    expect(values[1]).toMatchObject({ vendor: 'customendpoint', name: 'ModelDock · API 套餐 B', models: [{ id: 'shared-upstream', url: 'https://api-b.test/coding/v3/responses' }] });
    expect(text).toContain('// old custom model note stays');
    expect(store.createManagedBackup).toHaveBeenCalledWith('vscode-models', { version: 1, path: target, content: original });
    expect(existsSync(join(root, 'backups'))).toBe(false);
    const empty = { ...configured, listBindings: () => nativeFixture([]).listBindings().map(binding => binding.id === 'vscode' ? { ...binding, vscodeSyncScope: scope } : binding) };
    applyConfig(empty, 'vscode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(target, 'utf8'))).toEqual([foreign]); expect(readFileSync(target, 'utf8')).toContain('// old custom model note stays');
  });
  it('keeps all unrelated custom endpoints under explicit managed scope and does not modify files for invalid scope or malformed source', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(dirname(target), { recursive: true });
    const legacy = { name: '千问 Token Plan', vendor: 'customendpoint', models: [{ id: 'shared-upstream', url: 'https://qwen-legacy.test/v1/chat/completions' }] };
    const native = nativeFixture(['provider-b']); writeFileSync(target, '[\n// keep external custom source\n' + JSON.stringify(legacy) + '\n]');
    native.listBindings = () => store.listBindings().map(binding => ({ ...binding, mode: 'direct' as const, providerIds: ['provider-b'], modelIds: [], defaultModelId: 'native-1', vscodeSyncScope: undefined }));
    expect(buildConfig(native, 'vscode').instructions).toContain('仅替换 ModelDock');
    applyConfig(native, 'vscode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(target, 'utf8'))[0]).toEqual(legacy);
    const before = readFileSync(target, 'utf8');
    const invalid = { ...native, listBindings: () => native.listBindings().map(binding => binding.id === 'vscode' ? { ...binding, vscodeSyncScope: 'invalid' as any } : binding) };
    expect(() => applyConfig(invalid, 'vscode', root, join(root, 'backups'), root)).toThrow('同步范围无效'); expect(readFileSync(target, 'utf8')).toBe(before);
    writeFileSync(target, '{bad JSONC');
    const selected = { ...native, listBindings: () => native.listBindings().map(binding => binding.id === 'vscode' ? { ...binding, vscodeSyncScope: 'selected' as const } : binding) };
    expect(() => applyConfig(selected, 'vscode', root, join(root, 'backups'), root)).toThrow('文件格式有误'); expect(readFileSync(target, 'utf8')).toBe('{bad JSONC');
  });
  it('merges OpenCode groups preserving foreign models/MCP/comments and clears stale managed namespaces plus a dangling managed default on empty selection', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, '.config', 'opencode', 'opencode.jsonc'); mkdirSync(dirname(target), { recursive: true });
    const original = '{\n// keep unmanaged graph\n"model":"other/foreign","small_model":"modeldock/stale#high","agent":{"review":{"model":"modeldock-provider-b/shared-upstream#high","prompt":"keep"}},"command":{"ask":{"model":{"providerID":"modeldock-removed","model":"gone"},"template":"kept"}},"provider":{"other":{"name":"Foreign","models":{"foreign":{}}},"modeldock":{"name":"Old","models":{"stale":{}}},"modeldock-removed":{"models":{"gone":{}}}},"mcp":{"keep":{"command":["keep"]}}\n}';
    writeFileSync(target, original);
    applyConfig(nativeFixture(), 'opencode', root, join(root, 'backups'), root);
    const configured = parseJsonc(readFileSync(target, 'utf8'));
    expect(configured.provider.other).toEqual({ name: 'Foreign', models: { foreign: {} } }); expect(configured.mcp.keep.command).toEqual(['keep']);
    expect(configured.provider.modeldock).toBeUndefined(); expect(configured.provider['modeldock-removed']).toBeUndefined();
    expect(configured.model).toBe('modeldock-provider-b/shared-upstream');
    expect(configured.small_model).toBeUndefined();
    expect(configured.agent.review.model).toBe('modeldock-provider-b/shared-upstream#high');
    expect(configured.command.ask).toEqual({ template: 'kept' });
    expect(readFileSync(target, 'utf8')).toContain('keep unmanaged graph');
    applyConfig(nativeFixture([]), 'opencode', root, join(root, 'backups'), root);
    const cleared = parseJsonc(readFileSync(target, 'utf8'));
    expect(cleared.agent.review).toEqual({ prompt: 'keep' });
    expect(cleared.provider).toEqual({ other: { name: 'Foreign', models: { foreign: {} } } }); expect(cleared).not.toHaveProperty('model'); expect(cleared.mcp.keep.command).toEqual(['keep']);
    expect(readdirSync(join(root, 'backups')).map(file => readFileSync(join(root, 'backups', file), 'utf8'))).toContain(original);
    writeFileSync(target, original);
    applyConfig(nativeFixture([]), 'opencode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(target, 'utf8')).model).toBe('other/foreign');
  });
  it('preserves CRLF JSONC and unselected supplier data under paths containing spaces and Chinese characters', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock 配置 regression-')); roots.push(root);
    const configHome = join(root, '自定义 配置目录'), target = join(configHome, 'opencode', 'opencode.jsonc'); mkdirSync(dirname(target), { recursive: true });
    const foreign = { options: { apiKey: 'SYNTHETIC_FOREIGN_KEY' }, models: { old: { name: '旧模型' } } };
    const mcp = { keep: { type: 'local', command: ['synthetic-mcp', '参数 含空格'], enabled: false } };
    const original = [
      '{', '  // 保留原有供应商定义与注释',
      '  "enabled_providers": ["foreign", /* 保留白名单说明 */ "modeldock-retired"],',
      `  "provider": {"foreign": ${JSON.stringify(foreign)}},`,
      `  "mcp": ${JSON.stringify(mcp)}`, '}', '',
    ].join('\r\n');
    writeFileSync(target, original);
    for (const ids of [['provider-a'], []]) {
      const native = nativeFixture(ids);
      expect(applyConfig(native, 'opencode', root, join(root, '备份 目录'), root, { configHome })).toBe(target);
      const content = readFileSync(target, 'utf8'), errors: ParseError[] = [], value = parseJsonc(content, errors, { allowTrailingComma: true });
      expect(errors).toEqual([]); expect(value.enabled_providers).toEqual(['foreign', ...ids.map(id => `modeldock-${id}`)]);
      expect(value.provider.foreign).toEqual(foreign); expect(value.mcp).toEqual(mcp);
      expect(content).toContain('// 保留原有供应商定义与注释'); expect(content).toContain('/* 保留白名单说明 */');
      expect(content).toContain('\r\n'); expect(content.replace(/\r\n/g, '')).not.toContain('\n');
      applyConfig(native, 'opencode', root, join(root, '备份 目录'), root, { configHome });
      expect(readFileSync(target, 'utf8')).toBe(content);
    }
    expect(existsSync(join(root, '.config', 'opencode', 'opencode.json'))).toBe(false);
  });
  it('unblocks only the currently selected managed OpenCode suppliers and preserves all other denials and native policies', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-opencode-filters-')); roots.push(root);
    const target = join(root, '.config', 'opencode', 'opencode.json'); mkdirSync(dirname(target), { recursive: true });
    const policies = [{ action: 'provider.use', resource: 'blocked-foreign', effect: 'deny' }];
    writeFileSync(target, JSON.stringify({ enabled_providers: ['other'], disabled_providers: ['other', 'modeldock-provider-a', 'modeldock-provider-b', 'modeldock', 'modeldock-retired', 'modeldocker', 'other'], policies }));
    const native = nativeFixture(['provider-a', 'provider-b']);
    applyConfig(native, 'opencode', root, join(root, 'backups'), root);
    const value = parseJsonc(readFileSync(target, 'utf8'));
    expect(value.disabled_providers).toEqual(['other', 'modeldock', 'modeldock-retired', 'modeldocker', 'other']);
    expect(value.policies).toEqual(policies);
    for (const id of ['modeldock-provider-a', 'modeldock-provider-b']) {
      expect(value.enabled_providers).toContain(id); expect(value.disabled_providers).not.toContain(id);
    }
    applyConfig(nativeFixture([]), 'opencode', root, join(root, 'backups'), root);
    expect(parseJsonc(readFileSync(target, 'utf8')).disabled_providers).toEqual(value.disabled_providers);
  });
  it.each(['enabled_providers', 'disabled_providers'].flatMap(field => [null, 'other', {}, true, [42], ['other', null], ['other', {}]].map(value => ({ field, value }))))('refuses malformed OpenCode $field = $value before changing the original configuration', ({ field, value }) => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-opencode-filters-')); roots.push(root);
    const target = join(root, '.config', 'opencode', 'opencode.jsonc'); mkdirSync(dirname(target), { recursive: true });
    const original = '// leave malformed user configuration intact\n' + JSON.stringify({ model: 'other/legacy', provider: { other: { models: { legacy: {} } } }, mcp: { keep: {} }, [field]: value });
    writeFileSync(target, original);
    expect(() => applyConfig(nativeFixture(['provider-a']), 'opencode', root, join(root, 'backups'), root)).toThrow(field);
    expect(readFileSync(target, 'utf8')).toBe(original);
    expect(existsSync(join(root, 'backups'))).toBe(false); expect(existsSync(target + '.modeldock.tmp')).toBe(false);
  });
  it('preserves the native smoke fixture first-model comment and all JSONC notes across multi-source apply, reselect and clear', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, '.config', 'opencode', 'opencode.json'); mkdirSync(dirname(target), { recursive: true });
    const foreign = { name: 'Foreign Provider', npm: 'foreign-sdk', models: { foreign: { name: 'Foreign Model' } } };
    const mcp = { fixture: { type: 'local', command: ['synthetic-mcp-fixture'], enabled: false } };
    const comments = [
      '// foreign-opencode-comment must survive managed source updates',
      '/* keep inline model note */', '/* keep provider explanation */',
      '// keep repeated note', '// keep repeated note', '/* keep multiline\n   explanation */', '// keep mcp note',
    ];
    const original = `{
  ${comments[0]}
  "model":"foreign/foreign", ${comments[1]}
  ${comments[2]}
  "provider":{
    ${comments[3]}
    "foreign":${JSON.stringify(foreign)},
    ${comments[4]}
    "modeldock":{"name":"ModelDock","models":{}}
  },
  ${comments[5]}
  "mcp":${JSON.stringify(mcp)} ${comments[6]}
}`;
    writeFileSync(target, original);
    for (const ids of [['provider-a', 'provider-b'], ['provider-b'], []]) {
      applyConfig(nativeFixture(ids), 'opencode', root, join(root, 'backups'), root);
      const text = readFileSync(target, 'utf8'), errors: ParseError[] = [];
      const value = parseJsonc(text, errors, { allowTrailingComma: true }); expect(errors).toEqual([]);
      expect(value.provider.foreign).toEqual(foreign); expect(value.mcp).toEqual(mcp);
      for (const comment of new Set(comments)) expect(text.split(comment).length - 1).toBe(comments.filter(expected => expected === comment).length);
      if (!ids.length) { expect(value.model).toBeUndefined(); expect(Object.keys(value.provider)).toEqual(['foreign']); }
    }
    expect(readdirSync(join(root, 'backups')).map(file => readFileSync(join(root, 'backups', file), 'utf8'))).toContain(original);
  });
  it('retains leading and inline VS Code array comments while removing managed rows and leaves comment-like string values intact', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    const target = join(root, 'Code', 'User', 'chatLanguageModels.json'); mkdirSync(dirname(target), { recursive: true });
    const foreign = { name: 'https://foreign.example/*not a comment*/', vendor: 'openai', models: [] };
    writeFileSync(target, `[
// keep first-array note
{"name":"ModelDock","vendor":"customendpoint","models":[]}, /* keep middle-array note */
${JSON.stringify(foreign)} // keep final-array note
]`);
    for (const ids of [['provider-a', 'provider-b'], ['provider-a'], []]) {
      applyConfig(nativeFixture(ids), 'vscode', root, join(root, 'backups'), root);
      const text = readFileSync(target, 'utf8'), errors: ParseError[] = [];
      const value = parseJsonc(text, errors, { allowTrailingComma: true }); expect(errors).toEqual([]);
      expect(value[0]).toEqual(foreign); expect(text).toContain('// keep first-array note'); expect(text).toContain('/* keep middle-array note */'); expect(text).toContain('// keep final-array note');
      expect(text.split('/*not a comment*/').length - 1).toBe(1);
    }
  });
  it('publishes single-API Codex models as upstream IDs and rejects multiple sources while clearing legacy owned overrides on empty selection', () => {
    const single = nativeFixture(['provider-b']);
    expect(parseToml(buildConfig(single, 'codex').content).model).toBe('shared-upstream');
    expect(buildConfig(single, 'codex').content).toContain('https://api-b.test/coding/v3');
    expect(connectionKey(single, 'codex')).toBe('SYNTHETIC_KEY_provider-b');
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root);
    applyConfig(single, 'codex', root, join(root, 'backups'), root);
    expect(JSON.parse(readFileSync(join(root, '.codex', 'modeldock-models.json'), 'utf8')).models[0].slug).toBe('shared-upstream');
    expect(() => buildConfig(nativeFixture(), 'codex')).toThrow();
    applyConfig(nativeFixture([]), 'codex', root, join(root, 'backups'), root);
    const cleared = parseToml(readFileSync(join(root, '.codex', 'config.toml'), 'utf8'));
    expect(cleared).not.toHaveProperty('model_provider'); expect(cleared).not.toHaveProperty('model'); expect(cleared).not.toHaveProperty('model_catalog_json');
    expect(existsSync(join(root, '.codex', 'modeldock-models.json'))).toBe(false);
  });
  it('preserves pre-ModelDock Codex selection in managed state across repeated applies and restores it on uncheck-all without touching auth/MCP/foreign providers', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root); mkdirSync(join(root, '.codex'));
    const target = join(root, '.codex', 'config.toml'), auth = join(root, '.codex', 'auth.json');
    const original = 'model="foreign-model"\nmodel_provider="foreign"\nmodel_catalog_json="foreign-catalog.json"\n[mcp_servers.keep]\ncommand="keep"\n[model_providers.foreign]\nname="Foreign"\n';
    writeFileSync(target, original); writeFileSync(auth, 'keep-auth');
    writeFileSync(target + '.modeldock.tmp', 'unrelated-file');
    const state = new Map<string, unknown>();
    const managed = { ...nativeFixture(['provider-a']), getManagedState: <T>(key: string, fallback: T): T => structuredClone(state.has(key) ? state.get(key) as T : fallback), setManagedState: (key: string, value: unknown) => { state.set(key, structuredClone(value)); } };
    applyConfig(managed, 'codex', root, join(root, 'backups'), root);
    applyConfig(managed, 'codex', root, join(root, 'backups'), root);
    expect([...state.values()]).toMatchObject([{ version: 1, target, fields: { model: 'foreign-model', model_provider: 'foreign', model_catalog_json: 'foreign-catalog.json' } }]);
    expect(JSON.stringify([...state.values()])).not.toMatch(/SYNTHETIC_KEY|local-test-secret|PRIVATE_OAUTH|bearer/);
    const empty = { ...managed, listBindings: () => nativeFixture([]).listBindings() };
    applyConfig(empty, 'codex', root, join(root, 'backups'), root);
    const cleared = parseToml(readFileSync(target, 'utf8')) as any;
    expect(cleared).toMatchObject({ model: 'foreign-model', model_provider: 'foreign', model_catalog_json: 'foreign-catalog.json', mcp_servers: { keep: { command: 'keep' } }, model_providers: { foreign: { name: 'Foreign' } } });
    expect(cleared.model_providers.modeldock).toBeUndefined(); expect(readFileSync(auth, 'utf8')).toBe('keep-auth');
    expect(readFileSync(target + '.modeldock.tmp', 'utf8')).toBe('unrelated-file');
    expect(existsSync(join(root, '.codex', 'modeldock-models.json'))).toBe(false); expect([...state.values()]).toEqual([null]);
    expect(readdirSync(join(root, 'backups')).map(file => readFileSync(join(root, 'backups', file), 'utf8'))).toContain(original);
  });
  it('keeps a user-changed Codex provider/model/catalog when removing ModelDock and preserves a foreign catalog sharing its filename', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root); mkdirSync(join(root, '.codex'));
    const target = join(root, '.codex', 'config.toml');
    writeFileSync(target, 'model="original"\nmodel_provider="original-provider"\n');
    const state = new Map<string, unknown>();
    const managed = { ...nativeFixture(['provider-a']), getManagedState: <T>(key: string, fallback: T): T => structuredClone(state.has(key) ? state.get(key) as T : fallback), setManagedState: (key: string, value: unknown) => { state.set(key, structuredClone(value)); } };
    applyConfig(managed, 'codex', root, join(root, 'backups'), root);
    writeFileSync(target, 'model="new-user-model"\nmodel_provider="new-user-provider"\nmodel_catalog_json="new-user-catalog.json"\n[model_providers.modeldock]\nname="ModelDock"\n[model_providers.new-user-provider]\nname="User"\n');
    const catalogPath = join(root, '.codex', 'modeldock-models.json'), foreignCatalog = '{"models":[{"slug":"foreign","description":"Owned elsewhere"}]}';
    writeFileSync(catalogPath, foreignCatalog);
    expect(() => applyConfig(managed, 'codex', root, join(root, 'backups'), root)).toThrow('并非由 ModelDock 管理');
    applyConfig({ ...managed, listBindings: () => nativeFixture([]).listBindings() }, 'codex', root, join(root, 'backups'), root);
    const cleared = parseToml(readFileSync(target, 'utf8')) as any;
    expect(cleared).toMatchObject({ model: 'new-user-model', model_provider: 'new-user-provider', model_catalog_json: 'new-user-catalog.json' });
    expect(cleared.model_providers['new-user-provider'].name).toBe('User'); expect(cleared.model_providers.modeldock).toBeUndefined(); expect(readFileSync(catalogPath, 'utf8')).toBe(foreignCatalog);
  });
  it('does not change Codex files if capturing restore provenance fails and refuses corrupted restore records', () => {
    const root = mkdtempSync(join(tmpdir(), 'modeldock-adapter-')); roots.push(root); mkdirSync(join(root, '.codex'));
    const target = join(root, '.codex', 'config.toml'), original = 'model="foreign"\nmodel_provider="foreign-provider"\n'; writeFileSync(target, original);
    const failing = { ...nativeFixture(['provider-a']), getManagedState: <T>(_key: string, fallback: T) => fallback, setManagedState: () => { throw new Error('synthetic storage failure'); } };
    expect(() => applyConfig(failing, 'codex', root, join(root, 'backups'), root)).toThrow('synthetic storage');
    expect(readFileSync(target, 'utf8')).toBe(original); expect(existsSync(join(root, '.codex', 'modeldock-models.json'))).toBe(false);
    const corrupt = { ...nativeFixture([]), getManagedState: <T>() => ({ version: 1, target, fields: [] }) as T };
    expect(() => applyConfig(corrupt, 'codex', root, join(root, 'backups'), root)).toThrow('恢复记录无效'); expect(readFileSync(target, 'utf8')).toBe(original);
  });
  it('keeps native Copilot IDs stable across renames and key rotation, namespacing profiles and allowing duplicate upstream IDs as separate aliases', () => {
    const native = { ...nativeFixture(['provider-a']), dataDir: 'C:/fixtures/modeldock-a' };
    native.catalog.push({ ...native.catalog[0], id: 'variant', alias: 'variant-alias' });
    const before = buildCopilotDesktopPlan(native, true);
    native.providers[0].name = 'Renamed'; native.catalog[0].displayName = 'Renamed model';
    const after = buildCopilotDesktopPlan({ ...native, getSecret: () => ({ apiKey: 'ROTATED_SYNTHETIC_KEY' }) }, true);
    expect(after.providers[0].id).toBe(before.providers[0].id);
    expect(after.providers[0].models.map(model => model.id)).toEqual(before.providers[0].models.map(model => model.id));
    expect(before.providers[0].models.map(model => model.modelId)).toEqual(['shared-upstream', 'variant-alias']);
    expect(before.providers[0].models.map(model => model.wireModel)).toEqual(['shared-upstream', 'shared-upstream']);
    expect(buildCopilotDesktopPlan({ ...native, dataDir: 'C:/fixtures/modeldock-b' }).providers[0].id).not.toBe(before.providers[0].id);
    expect(before.providers[0].models.every(model => model.contextWindow! + model.maxOutputTokens! <= 64000)).toBe(true);
  });
  it('previews empty Copilot cleanup without reading keys and refuses the generic file adapter instead of touching Codex config', () => {
    const native = nativeFixture([]);
    const preview = buildConfig(native, 'copilot');
    expect(preview.canApply).toBe(true); expect(JSON.parse(preview.content)).toEqual({ providers: [] });
    expect(native.getSecret).not.toHaveBeenCalled();
    const root = mkdtempSync(join(tmpdir(), 'modeldock-copilot-')); roots.push(root);
    expect(() => applyConfig(native, 'copilot', root, join(root, 'backups'), root)).toThrow('原生接口');
    expect(existsSync(join(root, '.codex'))).toBe(false);
  });
});

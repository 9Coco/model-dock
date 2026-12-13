import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Model, ModelInput, Provider } from '../src/shared/types';
import { ModelCatalog, type CatalogStore } from '../src/main/catalog';
import { Store } from '../src/main/store';
import { applyConfig, buildConfig, buildCopilotDesktopPlan } from '../src/main/adapters';
import { prepareUpstream } from '../src/main/api-client';
import { lookupModelMetadata } from '../src/shared/model-metadata';
import { presetById } from '../src/shared/presets';

const provider: Provider = { id: 'api', name: 'Example', kind: 'openai-compatible', presetId: 'custom', baseUrl: 'https://api.example.test/v1', enabled: true, hasSecret: true, authStatus: 'ready', note: '' };
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
class MemoryStore implements CatalogStore {
  provider = { ...provider };
  models: Model[] = [];
  batches: ModelInput[][] = [];
  getProvider(id: string) { return id === this.provider.id ? { ...this.provider } : undefined; }
  listModels() { return this.models.map(model => ({ ...model })); }
  saveModels(inputs: ModelInput[]) {
    this.batches.push(inputs);
    const added = inputs.map((input, index) => ({ ...input, id: `new-${this.models.length + index}` }));
    this.models.push(...added);
    return added;
  }
}
function fixture(fetcher: typeof fetch = vi.fn(async () => json({ data: [{ id: 'real-model' }] })) as typeof fetch) {
  const store = new MemoryStore();
  const prepareRequest = vi.fn(async (p: Provider, path: string, body: Record<string, unknown>) => prepareUpstream(p, { apiKey: 'SYNTHETIC_ONLY' }, path, body));
  return { store, prepareRequest, catalog: new ModelCatalog(store, { prepareRequest }, { fetch: fetcher }) };
}
const servers: Server[] = [];
const persistentStores: Store[] = [];
const persistentFolders: string[] = [];
const syntheticCodec = { encrypt: (value: string) => `test:${Buffer.from(value).toString('base64')}`, decrypt: (value: string) => Buffer.from(value.slice(5), 'base64').toString() };
afterEach(async () => {
  vi.useRealTimers();
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); })));
  for (const store of persistentStores.splice(0)) store.close();
  for (const folder of persistentFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});
async function persistentCatalogFixture(fields: Record<string, unknown> = {}, baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3') {
  const dir = mkdtempSync(join(tmpdir(), 'modeldock-reasoning-chain-')); persistentFolders.push(dir);
  const store = await Store.create(dir, syntheticCodec); persistentStores.push(store);
  const source = store.saveProvider({ name: 'Synthetic Ark', kind: 'openai-compatible', presetId: baseUrl.endsWith('/coding/v3') ? 'volcengine-token' : 'volcengine-agent', baseUrl, enabled: true, apiKey: 'SYNTHETIC_ONLY' });
  const catalog = new ModelCatalog(store, { prepareRequest: async (provider, path, body) => prepareUpstream(provider, { apiKey: 'SYNTHETIC_ONLY' }, path, body) },
    { fetch: vi.fn(async () => json({ data: [{ id: 'kimi-k3', ...fields }] })) as typeof fetch });
  return { dir, store, source, catalog };
}
async function reopenAndSerializeVsCode(f: Awaited<ReturnType<typeof persistentCatalogFixture>>, selected: Model) {
  const binding = f.store.listBindings().find(item => item.id === 'vscode')!;
  f.store.saveBinding({ ...binding, enabled: true, mode: 'direct', providerIds: [f.source.id], modelIds: [selected.id], defaultModelId: selected.id, vscodeSyncScope: 'selected' });
  f.store.close();
  const reopened = await Store.create(f.dir, syntheticCodec); persistentStores.push(reopened);
  const saved = reopened.listModels().find(item => item.id === selected.id)!;
  const output = JSON.parse(buildConfig(reopened, 'vscode', true).content)[0].models[0];
  return { saved, output };
}

describe('real model catalog discovery and batch selection', () => {
  const legacyModel: Model = { id: 'saved', providerId: 'api', upstreamId: 'test-model', alias: 'my-route', displayName: '我的模型', wireApi: 'chat-completions', contextWindow: 0, enabled: true, tools: false, vision: false };

  it('fills GPT-6.2 API models on discovery and repairs saved unknown budgets for tool export', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'modeldock-gpt-6-2-')); persistentFolders.push(dir);
    const store = await Store.create(dir, syntheticCodec); persistentStores.push(store);
    const source = store.saveProvider({ name: 'OpenAI', kind: 'openai-compatible', presetId: 'openai',
      baseUrl: 'https://api.openai.com/v1', enabled: true, apiKey: 'SYNTHETIC_ONLY' });
    const ids = ['gpt-6.2-sol', 'gpt-6.2-astra'];
    const catalog = new ModelCatalog(store, {
      prepareRequest: async (provider, path, body) => prepareUpstream(provider, { apiKey: 'SYNTHETIC_ONLY' }, path, body),
    }, { fetch: async () => json({ data: ids.map(id => ({ id })) }) });
    const legacy = store.saveModel({ ...legacyModel, id: undefined, providerId: source.id,
      upstreamId: ids[0], alias: ids[0], wireApi: 'responses' });
    const budgets = { contextWindow: 1050000, maxInputTokens: 922000, maxOutputTokens: 128000 };
    const capabilities = { vision: true, tools: true, thinking: true, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      defaultReasoningEffort: 'medium', reasoningEffortFormat: 'responses' };

    const discovery = await catalog.discover(source.id);
    expect(discovery.models.find(model => model.upstreamId === ids[1])).toMatchObject({ ...budgets, ...capabilities });
    const { added: [added] } = catalog.addSelected(source.id, [{ upstreamId: ids[1] }]);
    expect(added).toMatchObject({ ...budgets, ...capabilities });
    expect(lookupModelMetadata(ids[0], source, 'chat-completions')).toMatchObject({ ...budgets, tools: false });

    for (const tool of ['opencode', 'vscode', 'codex', 'copilot']) {
      const binding = store.listBindings().find(item => item.id === tool)!;
      store.saveBinding({ ...binding, enabled: true, mode: 'direct', providerIds: [source.id],
        modelIds: [legacy.id, added.id], defaultModelId: legacy.id });
    }
    const preview = await catalog.previewParameters(source.id);
    const row = preview.rows.find(model => model.id === legacy.id)!;
    expect(row.missing).toContainEqual({ field: 'contextWindow', before: 0, after: 1050000, source: 'dictionary' });
    expect(catalog.applyParameters(source.id, preview.token, [legacy.id], true)).toBe(1);
    expect(store.listModels().find(model => model.id === legacy.id)).toMatchObject({
      ...budgets, ...capabilities, id: legacy.id, alias: legacy.alias, displayName: legacy.displayName,
    });
    const vscode = JSON.parse(buildConfig(store, 'vscode').content)[0].models;
    expect(vscode.find((model: { id: string }) => model.id === legacy.upstreamId)).toMatchObject({
      contextWindow: budgets.contextWindow, maxOutputTokens: budgets.maxOutputTokens,
      supportsReasoningEffort: capabilities.reasoningEfforts, defaultReasoningEffort: capabilities.defaultReasoningEffort,
    });
    const copilot = buildCopilotDesktopPlan(store).providers[0].models;
    expect(copilot.find(model => model.modelId === legacy.upstreamId)?.supportedReasoningEfforts).toEqual(capabilities.reasoningEfforts);

    const codexHome = join(dir, 'codex');
    applyConfig(store, 'codex', dir, join(dir, 'backups'), dir, { codexHome });
    const codex = JSON.parse(readFileSync(join(codexHome, 'modeldock-models.json'), 'utf8')).models;
    const codexLegacy = codex.find((model: { slug: string }) => model.slug === legacy.upstreamId);
    expect(codexLegacy).toMatchObject({ context_window: budgets.contextWindow, default_reasoning_level: capabilities.defaultReasoningEffort });
    expect(codexLegacy.supported_reasoning_levels.map((level: { effort: string }) => level.effort)).toEqual(capabilities.reasoningEfforts);
  });

  it('applies explicit parameter calibration to the same saved model and carries its capabilities into VS Code', async () => {
    const f = await persistentCatalogFixture({ context_window: 64000, input_modalities: ['text', 'image'], tools: true, effort: { supported_levels: ['low', 'high'], default_level: 'high' } });
    const model = f.store.saveModel({ ...legacyModel, id: undefined, providerId: f.source.id, upstreamId: 'kimi-k3', wireApi: 'responses', contextWindow: 16000 });
    const p = await f.catalog.previewParameters(f.source.id);
    const row = p.rows[0];
    for (const field of ['contextWindow', 'vision', 'tools']) expect(row.missing.map(change => change.field)).not.toContain(field);
    expect(row.all).toEqual(expect.arrayContaining([
      { field: 'reasoningEfforts', before: [], after: ['low', 'high'], source: 'catalog' },
      { field: 'vision', before: false, after: true, source: 'catalog' },
    ]));
    expect(f.store.listModels().find(m => m.id === model.id)?.vision).toBe(false);
    expect(f.catalog.applyParameters(f.source.id, p.token, [model.id], true)).toBe(1);
    expect(() => f.catalog.applyParameters(f.source.id, p.token, [model.id], true)).toThrow();
    const { saved, output } = await reopenAndSerializeVsCode(f, model);
    expect(saved).toMatchObject({ id: model.id, alias: model.alias, displayName: model.displayName, contextWindow: 64000, thinking: true });
    expect(output).toMatchObject({ vision: true, toolCalling: true, supportsReasoningEffort: ['low', 'high'], defaultReasoningEffort: 'high' });
  });

  it('uses Anthropic nested per-level flags, image_input, adaptive thinking and the model output limit', async () => {
    const f = fixture(async () => json({ data: [{ id: 'test-model', max_input_tokens: 300000, max_tokens: 16400,
      capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } },
        effort: { supported: true, low: { supported: true }, medium: { supported: false }, max: { supported: true } } } }] }));
    Object.assign(f.store.provider, { presetId: 'anthropic', baseUrl: 'https://api.anthropic.com', messagesAuth: 'api-key' });
    f.store.models = [{ ...legacyModel, wireApi: 'messages' }];
    const [row] = (await f.catalog.previewParameters('api')).rows;
    expect(Object.fromEntries(row.all.map(c => [c.field, c.after]))).toMatchObject({ contextWindow: 300000, maxInputTokens: 300000, maxOutputTokens: 16400, vision: true, adaptiveThinking: true, reasoningEfforts: ['low', 'max'], reasoningEffortFormat: 'messages' });
  });

  it('honors explicit live negatives and rejects concurrent edits to a preview batch', async () => {
    const f = fixture(async () => json({ data: [{ id: 'deepseek-flash', thinking: false, input_modalities: ['text'], effort: { supported_levels: [] } }] }));
    Object.assign(f.store.provider, { presetId: 'deepseek', baseUrl: 'https://api.deepseek.com' });
    f.store.models = [{ ...legacyModel, upstreamId: 'deepseek-flash', vision: true, thinking: true, reasoningEfforts: ['high'], defaultReasoningEffort: 'high' }];
    const p = await f.catalog.previewParameters('api');
    const changes = p.rows[0].all;
    expect(Object.fromEntries(changes.map(c => [c.field, c.after]))).toMatchObject({ thinking: false, vision: false, reasoningEfforts: [], defaultReasoningEffort: null });
    expect(changes.find(c => c.field === 'vision')?.source).toBe('catalog');
    f.store.models[0].alias = 'changed';
    expect(() => f.catalog.applyParameters('api', p.token, ['saved'], true)).toThrow('模型已变化');
    expect(f.store.batches).toHaveLength(0);
  });

  it.each([
    ['qwen-token', 'qwen3.8-flash', 'chat-completions', { thinking: true, vision: true }],
  ] as const)('keeps offline %s specifications scoped to the published route', async (presetId, upstreamId, wireApi, expected) => {
    const preset = presetById(presetId)!;
    const f = fixture();
    Object.assign(f.store.provider, { kind: preset.kind, presetId, baseUrl: preset.baseUrl, hasSecret: false, nativeAdapter: undefined });
    f.store.models = [{ ...legacyModel, upstreamId, wireApi }];
    const row = (await f.catalog.previewParameters('api')).rows[0];
    expect(Object.fromEntries(row.all.map(c => [c.field, c.after]))).toMatchObject(expected);
    Object.assign(f.store.provider, { baseUrl: 'https://unknown.invalid/v1' });
    expect((await f.catalog.previewParameters('api')).rows).toEqual([]);
  });
  it('fills missing saved reasoning only on explicit request using current upstream levels and the same model identity', async () => {
    const f = await persistentCatalogFixture({ supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'low' });
    const saved = f.store.saveModel({ providerId: f.source.id, upstreamId: 'kimi-k3', alias: 'my-route', displayName: '我的模型', wireApi: 'responses', contextWindow: 40960, enabled: true, tools: false, vision: false, reasoningEfforts: [] });
    const [row] = (await f.catalog.discover(f.source.id)).models;
    expect(row.availableReasoning?.levels).toEqual(['low', 'high']);
    const request = [{ upstreamId: saved.upstreamId, fillMissingReasoningFor: saved.id }];
    expect(f.catalog.addSelected(f.source.id, [{ upstreamId: saved.upstreamId }]).skipped).toEqual([saved.upstreamId]);
    expect(f.catalog.addSelected(f.source.id, [{ ...request[0], fillMissingReasoningFor: 'other' }]).updated).toBeUndefined();
    expect(f.catalog.addSelected(f.source.id, request).updated?.[0]).toMatchObject({ ...saved, thinking: true, reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' });
    expect(f.catalog.addSelected(f.source.id, request).skipped).toEqual([saved.upstreamId]);
  });
  it('discovers complete provider-specific Kimi defaults and saves the selected output budget rather than the native maximum', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'kimi-k3' }] })) as typeof fetch);
    f.store.provider.presetId = 'volcengine-agent'; f.store.provider.baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3';
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ contextWindow: 1024000, maxOutputTokens: 131072, thinking: true, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'max', reasoningEffortFormat: 'responses' });
    expect(result.models[0].metadataInferred).toEqual(expect.arrayContaining(['contextWindow', 'maxOutputTokens', 'thinking', 'reasoningEfforts']));
    const selected = f.catalog.addSelected('api', [{ upstreamId: 'kimi-k3' }]).added[0];
    expect(selected).toMatchObject({ contextWindow: 1024000, maxOutputTokens: 131072, thinking: true, reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'max', reasoningEffortFormat: 'responses' });
  });
  it.each(['https://ark.cn-beijing.volces.com/api/plan/v3', 'https://ark.cn-beijing.volces.com/api/coding/v3'])('persists maintained Kimi levels when the directory omits them and exports the current interface for %s', async baseUrl => {
    const f = await persistentCatalogFixture({}, baseUrl);
    const discovered = (await f.catalog.discover(f.source.id)).models[0];
    expect(discovered.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(discovered.metadataInferred).toEqual(expect.arrayContaining(['reasoningEfforts', 'defaultReasoningEffort', 'reasoningEffortFormat']));
    const selected = f.catalog.addSelected(f.source.id, [{ upstreamId: 'kimi-k3' }]).added[0];
    const { saved, output } = await reopenAndSerializeVsCode(f, selected);
    expect(saved).toMatchObject({ reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: 'max', reasoningEffortFormat: 'responses' });
    expect(output).toMatchObject({ supportsReasoningEffort: ['low', 'high', 'max'], defaultReasoningEffort: 'max', reasoningEffortFormat: 'responses', apiType: 'responses', url: `${baseUrl}/responses` });
  });
  it('persists and exports explicit user-selected levels instead of replacing them with maintained defaults', async () => {
    const f = await persistentCatalogFixture();
    await f.catalog.discover(f.source.id);
    const selected = f.catalog.addSelected(f.source.id, [{ upstreamId: 'kimi-k3', wireApi: 'chat-completions', thinking: true, reasoningEfforts: ['minimal', 'medium', 'xhigh'], defaultReasoningEffort: 'medium', reasoningEffortFormat: 'chat-completions' }]).added[0];
    const { saved, output } = await reopenAndSerializeVsCode(f, selected);
    expect(saved).toMatchObject({ reasoningEfforts: ['minimal', 'medium', 'xhigh'], defaultReasoningEffort: 'medium', reasoningEffortFormat: 'chat-completions' });
    expect(output).toMatchObject({ supportsReasoningEffort: ['minimal', 'medium', 'xhigh'], defaultReasoningEffort: 'medium', reasoningEffortFormat: 'chat-completions' });
  });
  it('allows the user to clear the maintained default effort while keeping selectable levels', async () => {
    const f = await persistentCatalogFixture();
    await f.catalog.discover(f.source.id);
    const selected = f.catalog.addSelected(f.source.id, [{ upstreamId: 'kimi-k3', reasoningEfforts: ['low', 'high', 'max'], defaultReasoningEffort: undefined, reasoningEffortFormat: 'responses' }]).added[0];
    const { saved, output } = await reopenAndSerializeVsCode(f, selected);
    expect(saved.reasoningEfforts).toEqual(['low', 'high', 'max']);
    expect(saved).not.toHaveProperty('defaultReasoningEffort');
    expect(output.supportsReasoningEffort).toEqual(['low', 'high', 'max']);
    expect(output).not.toHaveProperty('defaultReasoningEffort');
  });
  it.each([
    { thinking: false, reasoning_effort_format: 'responses', adaptive_thinking: true, min_thinking_budget: 1024, max_thinking_budget: 4096 },
    { capabilities: { supports: { reasoning: false } }, supported_reasoning_levels: ['high'] },
    { supported_reasoning_levels: [] },
    { supports_reasoning_effort: false },
  ])('preserves explicit upstream negative capabilities through persistence and VS Code export: %j', async fields => {
    const f = await persistentCatalogFixture(fields);
    const discovered = (await f.catalog.discover(f.source.id)).models[0];
    expect(discovered.reasoningEfforts).toEqual([]);
    for (const key of ['defaultReasoningEffort', 'reasoningEffortFormat']) expect(discovered).not.toHaveProperty(key);
    expect(discovered.metadataInferred ?? []).not.toContain('reasoningEfforts');
    const selected = f.catalog.addSelected(f.source.id, [{ upstreamId: 'kimi-k3' }]).added[0];
    const { saved, output } = await reopenAndSerializeVsCode(f, selected);
    expect(saved.reasoningEfforts).toEqual([]);
    for (const key of ['supportsReasoningEffort', 'defaultReasoningEffort', 'reasoningEffortFormat']) expect(output).not.toHaveProperty(key);
    if (fields.thinking === false || fields.capabilities) {
      expect(saved.thinking).toBe(false); expect(output.thinking).toBe(false);
      for (const key of ['adaptiveThinking', 'minThinkingBudget', 'maxThinkingBudget']) expect(saved).not.toHaveProperty(key);
    }
  });
  it('retains budget-based thinking when upstream explicitly has no selectable effort levels', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'kimi-k3', thinking: true, supported_reasoning_levels: [], min_thinking_budget: 1024, max_thinking_budget: 4096 }] })) as typeof fetch);
    f.store.provider.presetId = 'volcengine-agent'; f.store.provider.baseUrl = 'https://ark.cn-beijing.volces.com/api/plan/v3';
    const discovered = (await f.catalog.discover('api')).models[0];
    expect(discovered).toMatchObject({ thinking: true, reasoningEfforts: [], minThinkingBudget: 1024, maxThinkingBudget: 4096 });
    expect(discovered).not.toHaveProperty('reasoningEffortFormat');
  });
  it('honors explicit upstream false capabilities and an empty reasoning list while filling only missing input/output fields', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-6.1-sol', context_window: 900000, max_input_tokens: 800000,
      max_output_tokens: 50000, tools: false, vision: false, thinking: false, supported_reasoning_levels: [] }] })) as typeof fetch);
    f.store.provider.baseUrl = 'https://api.openai.com/v1';
    const candidate = (await f.catalog.discover('api')).models[0];
    expect(candidate).toMatchObject({ contextWindow: 900000, maxInputTokens: 800000, maxOutputTokens: 50000,
      tools: false, vision: false, thinking: false, reasoningEfforts: [] });
    expect(candidate).not.toHaveProperty('defaultReasoningEffort');
    for (const key of ['contextWindow', 'maxInputTokens', 'maxOutputTokens', 'tools', 'vision', 'thinking', 'reasoningEfforts']) expect(candidate.metadataInferred ?? []).not.toContain(key);
    expect(f.catalog.addSelected('api', [{ upstreamId: 'gpt-6.1-sol' }]).added[0]).toMatchObject({ maxInputTokens: 800000, maxOutputTokens: 50000, thinking: false, reasoningEfforts: [] });
  });
  it('parses independent directory limits and rejects default max_tokens as a published output limit', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'independent-limits', max_input_tokens: 200000, max_output_tokens: 32000 },
      { id: 'default-budget', max_tokens: 8192, max_input_tokens: '200000', max_output_tokens: -1 },
      { id: 'nested-limits', capabilities: { limits: { max_prompt_tokens: 64000, max_completion_tokens: 12000 }, supports: { reasoning: false } } },
    ] })) as typeof fetch);
    const candidates = (await f.catalog.discover('api')).models;
    expect(candidates[0]).toMatchObject({ contextWindow: 232000, maxInputTokens: 200000, maxOutputTokens: 32000 });
    expect(candidates[1]).toMatchObject({ contextWindow: 0 });
    for (const key of ['maxInputTokens', 'maxOutputTokens', 'thinking', 'reasoningEfforts']) expect(candidates[1]).not.toHaveProperty(key);
    expect(candidates[2]).toMatchObject({ contextWindow: 76000, maxInputTokens: 64000, maxOutputTokens: 12000, thinking: false });
    expect(f.catalog.addSelected('api', [{ upstreamId: 'independent-limits', maxOutputTokens: 24000, thinking: false }]).added[0])
      .toMatchObject({ contextWindow: 232000, maxInputTokens: 200000, maxOutputTokens: 24000, thinking: false });
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'nested-limits', maxOutputTokens: -1 }])).toThrow('模型规格参数');
  });
  it('keeps an explicit negative reasoning-effort capability authoritative over official defaults', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-6.1-sol', capabilities: { supports: { reasoning_effort: false } } }] })) as typeof fetch);
    f.store.provider.baseUrl = 'https://api.openai.com/v1';
    const candidate = (await f.catalog.discover('api')).models[0];
    expect(candidate.reasoningEfforts).toEqual([]); expect(candidate).not.toHaveProperty('defaultReasoningEffort');
    expect(candidate.metadataInferred ?? []).not.toContain('reasoningEfforts');
    expect(f.catalog.addSelected('api', [{ upstreamId: 'gpt-6.1-sol' }]).added[0].reasoningEfforts).toEqual([]);
  });
  it('uses a safe initial output budget for a published full-context limit while preserving upstream attribution and explicit choices', async () => {
    const fetcher = vi.fn(async () => json({ data: [{ id: 'MiniMax-M2.5', context_window: 204800, max_output_tokens: 204800 }] }));
    const f = fixture(fetcher as typeof fetch);
    f.store.provider.presetId = 'anthropic'; f.store.provider.baseUrl = 'https://api.minimax.io/anthropic';
    const candidate = (await f.catalog.discover('api')).models[0];
    expect(candidate).toMatchObject({ contextWindow: 204800, maxOutputTokens: 65536, metadataSource: 'upstream' });
    expect(candidate.metadataInferred ?? []).not.toContain('maxOutputTokens');
    const saved = f.catalog.addSelected('api', [{ upstreamId: 'MiniMax-M2.5', maxOutputTokens: 190000 }]).added[0];
    expect(saved.maxOutputTokens).toBe(190000);
    expect((await f.catalog.discover('api')).models[0]).toMatchObject({ existingModelId: saved.id, maxOutputTokens: 190000 });
    expect(f.store.models[0].maxOutputTokens).toBe(190000);
  });
  it('uses one quarter of the actual context when a published output cap has no usable preferred budget', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'unknown-large-output', context_window: 200000, max_output_tokens: 400000 },
      { id: 'MiniMax-M2.5', context_window: 32000, max_output_tokens: 32000 },
      { id: 'unknown-smaller-output', context_window: 200000, max_output_tokens: 100000 },
    ] })) as typeof fetch);
    f.store.provider.presetId = 'anthropic'; f.store.provider.baseUrl = 'https://api.minimax.io/anthropic';
    const candidates = (await f.catalog.discover('api')).models;
    expect(candidates[0]).toMatchObject({ contextWindow: 200000, maxOutputTokens: 50000, metadataSource: 'upstream' });
    expect(candidates[1]).toMatchObject({ contextWindow: 32000, maxOutputTokens: 8000, metadataSource: 'upstream' });
    expect(candidates[2]).toMatchObject({ contextWindow: 200000, maxOutputTokens: 100000, metadataSource: 'upstream' });
    expect(candidates[0]).not.toHaveProperty('metadataInferred');
    const added = f.catalog.addSelected('api', [{ upstreamId: 'unknown-large-output' }, { upstreamId: 'MiniMax-M2.5' }]).added;
    expect(added.map(model => model.maxOutputTokens)).toEqual([50000, 8000]);
  });
  it('keeps every saved specification and absent old field unchanged during rediscovery', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'saved-model', max_input_tokens: 100000, max_output_tokens: 50000, thinking: true, supported_reasoning_levels: ['high'] }, { id: 'gpt-6.1-sol' }] })) as typeof fetch);
    const saved: Model = { id: 'saved', providerId: 'api', upstreamId: 'saved-model', alias: 'saved-model', displayName: 'Saved',
      wireApi: 'responses', contextWindow: 1234, tools: false, vision: false, enabled: true, maxInputTokens: 777, maxOutputTokens: 33,
      thinking: false, reasoningEffortFormat: 'responses', adaptiveThinking: false, minThinkingBudget: 0, maxThinkingBudget: 0, reasoningEfforts: [] };
    const old: Model = { id: 'old', providerId: 'api', upstreamId: 'gpt-6.1-sol', alias: 'old', displayName: 'Old', wireApi: 'responses', contextWindow: 128000, tools: true, vision: false, enabled: true };
    f.store.models = [saved, old];
    const candidates = (await f.catalog.discover('api')).models;
    expect(candidates[0]).toMatchObject({ maxInputTokens: 777, maxOutputTokens: 33, thinking: false, reasoningEffortFormat: 'responses', adaptiveThinking: false, minThinkingBudget: 0, maxThinkingBudget: 0, reasoningEfforts: [] });
    for (const key of ['maxInputTokens', 'maxOutputTokens', 'thinking', 'reasoningEffortFormat', 'adaptiveThinking', 'minThinkingBudget', 'maxThinkingBudget']) expect(candidates[1]).not.toHaveProperty(key);
    expect(f.catalog.addSelected('api', [{ upstreamId: 'saved-model' }, { upstreamId: 'gpt-6.1-sol' }])).toEqual({ added: [], skipped: ['saved-model', 'gpt-6.1-sol'] });
    expect(f.store.models).toEqual([saved, old]);
  });
  it('discovers Anthropic native models with version/auth headers, preserving /anthropic and native after_id pagination', async () => {
    const seen: unknown[] = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, method: req.method, key: req.headers['x-api-key'], auth: req.headers.authorization, version: req.headers['anthropic-version'] });
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(req.url?.includes('after_id=')
        ? { data: [{ id: 'claude-second', type: 'model', display_name: 'Second' }], has_more: false, last_id: 'claude-second' }
        : { data: [{ id: 'claude-first', type: 'model', display_name: 'First', max_input_tokens: 100000, capabilities: { image_input: { supported: true } } }], has_more: true, last_id: 'claude-first' }));
    }); servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const f = fixture(fetch); f.store.provider.presetId = 'anthropic';
    f.store.provider.messagesAuth = 'api-key';
    f.store.provider.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/anthropic/v1`;
    const result = await f.catalog.discover('api');
    expect(result).toMatchObject({ ok: true });
    expect(result.models).toHaveLength(2);
    expect(result.models[0]).toMatchObject({ upstreamId: 'claude-first', displayName: 'First', wireApi: 'messages', contextWindow: 100000, vision: true });
    expect(result.models[1]).toMatchObject({ upstreamId: 'claude-second', wireApi: 'messages' });
    expect(seen).toEqual(['/anthropic/v1/models', '/anthropic/v1/models?after_id=claude-first'].map(url => ({ url, method: 'GET', key: 'SYNTHETIC_ONLY', auth: undefined, version: '2023-06-01' })));
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_ONLY');
    expect(f.catalog.addSelected('api', [{ upstreamId: 'claude-first' }]).added[0]).toMatchObject({ wireApi: 'messages', upstreamId: 'claude-first' });
  });
  it.each(['api-key', 'bearer'] as const)('uses native catalog semantics and selected %s auth for custom Messages models', async messagesAuth => {
    const fetcher = vi.fn(async (url, init) => {
      expect(url).toBe('https://gateway.example.test/anthropic/v1/models');
      expect(new Headers(init?.headers).get('x-api-key')).toBe(messagesAuth === 'api-key' ? 'SYNTHETIC_ONLY' : null);
      expect(new Headers(init?.headers).get('authorization')).toBe(messagesAuth === 'bearer' ? 'Bearer SYNTHETIC_ONLY' : null);
      expect(new Headers(init?.headers).get('anthropic-version')).toBe('2023-06-01');
      return json({ data: [{ id: 'saved-native', type: 'model' }, { id: 'new-native', type: 'model' }] });
    });
    const f = fixture(fetcher as typeof fetch); f.store.provider.baseUrl = 'https://gateway.example.test/anthropic';
    f.store.provider.messagesAuth = messagesAuth;
    f.store.models = [{ id: 'native', providerId: 'api', upstreamId: 'saved-native', alias: 'existing', displayName: 'Existing Name', wireApi: 'messages', contextWindow: 12345, tools: true, vision: false, enabled: true }];
    const result = await f.catalog.discover('api');
    expect(result).toMatchObject({ ok: true });
    expect(result.models[0]).toMatchObject({ existingModelId: 'native', wireApi: 'messages', contextWindow: 12345, tools: true, displayName: 'Existing Name' });
    expect(result.models[1]).toMatchObject({ upstreamId: 'new-native', wireApi: 'messages' });
    expect(f.catalog.addSelected('api', [{ upstreamId: 'new-native', wireApi: 'messages' }]).added[0].wireApi).toBe('messages');
  });
  it.each(['api-key', 'bearer'] as const)('sends only selected %s auth to the native model directory (local upstream)', async messagesAuth => {
    const seen: unknown[] = [];
    const server = createServer((req, res) => {
      seen.push({ key: req.headers['x-api-key'], auth: req.headers.authorization });
      const valid = messagesAuth === 'api-key' ? req.headers['x-api-key'] === 'SYNTHETIC_ONLY' && !req.headers.authorization
        : req.headers.authorization === 'Bearer SYNTHETIC_ONLY' && !req.headers['x-api-key'];
      res.setHeader('Content-Type', 'application/json');
      if (!valid) { res.statusCode = 401; res.end('{}'); return; }
      res.end(JSON.stringify({ data: [{ id: 'claude-native' }], has_more: false }));
    }); servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const f = fixture(fetch); f.store.provider.presetId = 'anthropic'; f.store.provider.messagesAuth = messagesAuth;
    f.store.provider.baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}/anthropic`;
    expect(await f.catalog.discover('api')).toMatchObject({ ok: true, models: [expect.objectContaining({ wireApi: 'messages', upstreamId: 'claude-native' })] });
    expect(seen).toEqual([{ key: messagesAuth === 'api-key' ? 'SYNTHETIC_ONLY' : undefined, auth: messagesAuth === 'bearer' ? 'Bearer SYNTHETIC_ONLY' : undefined }]);
  });
  it('invalidates a discovery selection when its Messages auth mode changes', async () => {
    const f = fixture(); f.store.provider.presetId = 'anthropic'; f.store.provider.messagesAuth = 'bearer';
    expect((await f.catalog.discover('api')).ok).toBe(true);
    f.store.provider.messagesAuth = 'api-key';
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'real-model' }])).toThrow('供应商配置');
  });
  it('refuses a forged prepared endpoint before normalizing custom Messages catalog URLs', async () => {
    const fetcher = vi.fn(async () => json({ data: [] })); const f = fixture(fetcher as typeof fetch);
    f.store.models = [{ id: 'native', providerId: 'api', upstreamId: 'saved-native', alias: 'existing', displayName: 'Existing', wireApi: 'messages', contextWindow: 0, tools: true, vision: false, enabled: true }];
    f.prepareRequest.mockImplementation(async (p, path, body) => ({ ...prepareUpstream(p, { apiKey: 'SYNTHETIC_ONLY' }, path, body), url: 'https://attacker.example.test/v1/models' }));
    expect(await f.catalog.discover('api')).toMatchObject({ ok: false, errorCategory: 'invalid-provider' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('does not treat a Messages completion or native error as a model directory', async () => {
    for (const payload of [{ id: 'msg_synthetic', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'PRIVATE_RESPONSE' }] },
      { type: 'error', error: { message: 'PRIVATE_ERROR_BODY SYNTHETIC_ONLY' } }]) {
      const f = fixture(vi.fn(async () => json(payload)) as typeof fetch); f.store.provider.presetId = 'anthropic';
      const result = await f.catalog.discover('api');
      expect(result).toMatchObject({ ok: false, errorCategory: 'invalid-response', models: [] });
      expect(JSON.stringify(result)).not.toMatch(/PRIVATE_RESPONSE|PRIVATE_ERROR_BODY|SYNTHETIC_ONLY/);
    }
  });
  it('uses the actual configured base path, authenticated GET and refuses redirects (local mock server)', async () => {
    const seen: { url: string; method: string; auth: string | undefined }[] = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url!, method: req.method!, auth: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ data: [{ id: 'served-model' }] }));
    }); servers.push(server);
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const f = fixture(fetch); f.store.provider.baseUrl = `http://127.0.0.1:${port}/api/coding/v3`;
    expect((await f.catalog.discover('api')).models.map(model => model.upstreamId)).toEqual(['served-model']);
    expect(seen).toEqual([{ url: '/api/coding/v3/models', method: 'GET', auth: 'Bearer SYNTHETIC_ONLY' }]);
  });
  it('preserves real DeepSeek metadata and current preset protocol, deduplicating IDs', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'discovered-flash', name: 'Upstream Display', context_window: 1048576, input_modalities: ['text', 'image'] },
      { id: 'discovered-flash', name: 'Duplicate' }, { id: 'plain-model' },
    ] })) as typeof fetch);
    f.store.provider.presetId = 'deepseek';
    const result = await f.catalog.discover('api');
    expect(result.ok).toBe(true);
    expect(result.models).toHaveLength(2);
    expect(result.models[0]).toMatchObject({ upstreamId: 'discovered-flash', displayName: 'Upstream Display', contextWindow: 1048576, wireApi: 'responses', vision: true, tools: false, metadataSource: 'upstream', metadataDefaults: ['tools'] });
    expect(result.models[1]).toMatchObject({ contextWindow: 0, vision: false, tools: false, metadataSource: 'defaults', metadataDefaults: ['contextWindow', 'tools', 'vision'] });
  });
  it('distinguishes missing capability fields from explicit false even with partial upstream metadata', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'context-only', context_window: 100000 },
      { id: 'explicit-false', tools: false, vision: false },
      { id: 'text-only', input_modalities: ['text'], supports_tools: true },
      { id: 'zero-context', context_window: 0, capabilities: { tools: false, vision: true } },
      { id: 'explicit-vision-false', vision: false, input_modalities: ['text', 'image'] },
      { id: 'bad-modalities', input_modalities: [false, null, {}] },
    ] })) as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ tools: false, vision: false, metadataSource: 'upstream', metadataDefaults: ['tools', 'vision'] });
    expect(result.models[1]).toMatchObject({ tools: false, vision: false, metadataDefaults: ['contextWindow'] });
    expect(result.models[2]).toMatchObject({ tools: true, vision: false, metadataDefaults: ['contextWindow'] });
    expect(result.models[3]).toMatchObject({ contextWindow: 0, tools: false, vision: true, metadataDefaults: ['contextWindow'] });
    expect(result.models[4]).toMatchObject({ vision: false, metadataDefaults: ['contextWindow', 'tools'] });
    expect(result.models[5]).toMatchObject({ vision: false, metadataDefaults: ['contextWindow', 'tools', 'vision'] });
  });
  it('fills missing supported capabilities from official metadata without changing the provider protocol', async () => {
    const known = lookupModelMetadata('gpt-4o')!;
    expect(known).toMatchObject({ vision: true });
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-4o' }] })) as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ contextWindow: known.contextWindow, vision: true, tools: known.tools, wireApi: 'chat-completions',
      metadataSource: 'defaults', metadataDefaults: [], metadataInferred: expect.arrayContaining(['contextWindow', 'vision', 'tools']),
      metadataReference: { sourceUrl: known.sourceUrl, verifiedAt: known.verifiedAt } });
    expect(f.catalog.addSelected('api', [{ upstreamId: 'gpt-4o' }]).added[0]).toMatchObject({ contextWindow: known.contextWindow, vision: true, tools: known.tools, wireApi: 'chat-completions' });
  });
  it.each([
    [{ context_window: 32000 }, { contextWindow: 32000, vision: true }, ['vision']],
    [{ vision: false }, { vision: false }, ['contextWindow']],
    [{ input_modalities: ['text'] }, { vision: false }, ['contextWindow']],
    [{ vision: false, input_modalities: ['text', 'image'] }, { vision: false }, ['contextWindow']],
  ])('respects usable upstream declarations and infers each missing field separately (%j)', async (upstream, expected, inferred) => {
    const known = lookupModelMetadata('gpt-4o')!;
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-4o', ...upstream }] })) as typeof fetch);
    const model = (await f.catalog.discover('api')).models[0];
    expect(model).toMatchObject({ contextWindow: known.contextWindow, metadataSource: 'upstream', metadataDefaults: [], metadataInferred: expect.arrayContaining(inferred), ...expected });
    expect(model.metadataReference).toEqual({ sourceUrl: known.sourceUrl, verifiedAt: known.verifiedAt });
  });
  it('keeps fully declared upstream metadata authoritative and omits dictionary attribution', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-4o', context_window: 16000, tools: false, vision: false, max_input_tokens: 12000, max_output_tokens: 4000, thinking: false, supported_reasoning_levels: [] }] })) as typeof fetch);
    const model = (await f.catalog.discover('api')).models[0];
    expect(model).toMatchObject({ contextWindow: 16000, tools: false, vision: false, metadataSource: 'upstream', metadataDefaults: [] });
    expect(model).not.toHaveProperty('metadataInferred');
    expect(model).not.toHaveProperty('metadataReference');
  });
  it('does not let malformed metadata mask valid alternatives, including OpenRouter input modalities', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'gpt-4o', context_window: 'invalid', contextWindow: -1, context_length: 64000, vision: 'false', supports_vision: false },
      { id: 'router-model', context_window: 0, context_length: 200000, input_modalities: [null, false, 'invalid'], architecture: { input_modalities: ['text', 'image'] } },
      { id: 'capability-model', context_window: -1, capabilities: { limits: { max_context_window_tokens: 128000 }, input_modalities: ['text'] } },
    ] })) as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ contextWindow: 64000, vision: false, metadataSource: 'upstream', metadataDefaults: [] });
    expect(result.models[0].metadataInferred).not.toContain('contextWindow');
    expect(result.models[0].metadataInferred).not.toContain('vision');
    expect(result.models[1]).toMatchObject({ contextWindow: 200000, vision: true, metadataSource: 'upstream', metadataDefaults: ['tools'] });
    expect(result.models[2]).toMatchObject({ contextWindow: 128000, vision: false, metadataSource: 'upstream', metadataDefaults: ['tools'] });
  });
  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '128000'])('fills invalid upstream context (%j) while ignoring unusable input metadata', async contextWindow => {
    const known = lookupModelMetadata('gpt-4o')!;
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-4o', context_window: contextWindow, vision: 'yes', input_modalities: [false, null, {}, 'invalid'] }] })) as typeof fetch);
    expect((await f.catalog.discover('api')).models[0]).toMatchObject({ contextWindow: known.contextWindow, vision: true,
      metadataSource: 'defaults', metadataDefaults: [], metadataInferred: expect.arrayContaining(['contextWindow', 'vision']) });
  });
  it('keeps unknown and near-collision IDs unset instead of inferring from their display names', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'gpt-4o-not-a-release' }, { id: 'custom-model', display_name: 'gpt-4o' }] })) as typeof fetch);
    for (const model of (await f.catalog.discover('api')).models) {
      expect(model).toMatchObject({ contextWindow: 0, vision: false, tools: false, metadataSource: 'defaults', metadataDefaults: ['contextWindow', 'tools', 'vision'] });
      expect(model).not.toHaveProperty('metadataInferred');
      expect(model).not.toHaveProperty('metadataReference');
    }
  });
  it('persists explicit user zero and false overrides and displays saved settings after rediscovery', async () => {
    const fetcher = vi.fn(async () => json({ data: [{ id: 'gpt-4o' }] }));
    const f = fixture(fetcher as typeof fetch);
    await f.catalog.discover('api');
    expect(f.catalog.addSelected('api', [{ upstreamId: 'gpt-4o', alias: 'my-model', displayName: 'My Model', contextWindow: 0,
      vision: false, tools: true, wireApi: 'responses', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' }]).added[0])
      .toMatchObject({ contextWindow: 0, vision: false, tools: true });
    f.store.models[0].enabled = false;
    const saved = structuredClone(f.store.models[0]);
    fetcher.mockImplementation(async () => json({ data: [{ id: 'gpt-4o', context_window: 32000, vision: true, tools: false,
      supported_reasoning_levels: ['high'], default_reasoning_level: 'high' }] }));
    const model = (await f.catalog.discover('api')).models[0];
    expect(model).toMatchObject({ existingModelId: saved.id, alias: 'my-model', displayName: 'My Model', contextWindow: 0,
      vision: false, tools: true, wireApi: 'responses', reasoningEfforts: ['low'], defaultReasoningEffort: 'low' });
    expect(model).not.toHaveProperty('metadataDefaults');
    expect(model).not.toHaveProperty('metadataInferred');
    expect(model).not.toHaveProperty('metadataReference');
    expect(f.catalog.addSelected('api', [{ upstreamId: 'gpt-4o', contextWindow: 32000, vision: true }])).toEqual({ added: [], skipped: ['gpt-4o'] });
    expect(f.store.models).toEqual([saved]);
    expect(f.store.batches).toHaveLength(1);
  });
  it('follows only same model route pagination and handles has_more cursors', async () => {
    const urls: string[] = [];
    const f = fixture(vi.fn(async url => {
      urls.push(String(url));
      return urls.length === 1 ? json({ data: [{ id: 'a' }], has_more: true, last_id: 'a' }) : json({ data: [{ id: 'a' }, { id: 'b' }], has_more: false });
    }) as typeof fetch);
    expect((await f.catalog.discover('api')).models.map(model => model.upstreamId)).toEqual(['a', 'b']);
    expect(urls).toEqual(['https://api.example.test/v1/models', 'https://api.example.test/v1/models?after=a']);
  });
  it.each(['https://attacker.test/v1/models', '/v1/chat/completions', '/v1/models?token=private', '/v1/models#redirect'])('rejects unsafe pagination %s before sending credentials', async next => {
    const fetcher = vi.fn(async () => json({ data: [{ id: 'a' }], next }));
    const f = fixture(fetcher as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result).toMatchObject({ ok: false, errorCategory: 'invalid-response', models: [] });
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow('目录已过期');
  });
  it('rejects repeated pages and excessive page counts without caching partial models', async () => {
    const looping = fixture(vi.fn(async () => json({ data: [{ id: 'a' }], next: '?page=1' })) as typeof fetch);
    expect((await looping.catalog.discover('api')).ok).toBe(false);
    const fetcher = vi.fn(async () => json({ data: [{ id: 'a' }], next_page: fetcher.mock.calls.length + 1 }));
    const bounded = fixture(fetcher as typeof fetch);
    expect((await bounded.catalog.discover('api')).ok).toBe(false);
    expect(fetcher).toHaveBeenCalledTimes(5);
    expect(() => bounded.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow();
  });
  it.each([[401, 'authentication'], [402, 'upstream'], [403, 'permission'], [404, 'unsupported'], [405, 'unsupported'], [429, 'rate-limit'], [503, 'upstream']] as const)('classifies HTTP %s and never exposes upstream error text', async (status, category) => {
    const f = fixture(vi.fn(async () => json({ error: 'SYNTHETIC_ONLY SECRET_ECHO' }, status)) as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result).toMatchObject({ ok: false, statusCode: status, errorCategory: category, models: [] });
    expect(JSON.stringify(result)).not.toContain('SECRET_ECHO');
    expect(JSON.stringify(result)).not.toContain('SYNTHETIC_ONLY');
    if (status === 402) expect(result.message).toContain('余额不足');
  });
  it('does not invent a catalog on 404, non-JSON, malformed JSON, or non-list payloads', async () => {
    for (const response of [new Response('<html>LOGIN SECRET_ECHO</html>', { headers: { 'Content-Type': 'text/html' } }), new Response('not-json'), json({ error: 'SECRET_ECHO' })]) {
      const f = fixture(vi.fn(async () => response) as typeof fetch);
      expect(await f.catalog.discover('api')).toMatchObject({ ok: false, errorCategory: 'invalid-response', models: [] });
      expect(f.store.models).toEqual([]);
    }
  });
  it('bounds declared and streamed response sizes', async () => {
    for (const response of [new Response('{}', { headers: { 'Content-Length': '3000000' } }), new Response(' '.repeat(2 * 1024 * 1024 + 1))]) {
      const f = fixture(vi.fn(async () => response) as typeof fetch);
      expect(await f.catalog.discover('api')).toMatchObject({ ok: false, errorCategory: 'invalid-response', models: [] });
    }
  });
  it('returns safe network failures and bounds stalled body reads', async () => {
    const failed = fixture(vi.fn(async () => { throw new Error('SYNTHETIC_ONLY in error'); }) as typeof fetch);
    expect(await failed.catalog.discover('api')).toMatchObject({ ok: false, errorCategory: 'network' });
    // A controlled signal exercises a stalled stream's cancellation without
    // a wall-clock delay or dependence on Node's native timeout timer.
    const timeout = new AbortController();
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(timeout.signal);
    const timed = fixture(vi.fn(async () => new Response(new ReadableStream<Uint8Array>({ start() {} }))) as typeof fetch);
    const timedPending = timed.catalog.discover('api');
    await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); timeout.abort();
    expect(await timedPending).toMatchObject({ ok: false, errorCategory: 'timeout' });
    timeoutSpy.mockRestore();
  });
  it('accepts an empty successful catalog without treating any model as authorized', async () => {
    const f = fixture(vi.fn(async () => json({ data: [] })) as typeof fetch);
    expect(await f.catalog.discover('api')).toMatchObject({ ok: true, models: [] });
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'invented' }])).toThrow('最近读取');
  });
  it('requires credentials and never calls the network for missing providers or keys', async () => {
    const fetcher = vi.fn(async () => json({ data: [] }));
    const f = fixture(fetcher as typeof fetch);
    expect(await f.catalog.discover('missing')).toMatchObject({ ok: false, errorCategory: 'invalid-provider' });
    f.store.provider.hasSecret = false;
    expect(await f.catalog.discover('api')).toMatchObject({ ok: false, errorCategory: 'missing-credentials' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('preserves existing custom aliases, suggests unique aliases, and saves one validated batch', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'old' }, { id: 'new' }, { id: 'third' }] })) as typeof fetch);
    f.store.models = [ { id: 'existing', providerId: 'api', upstreamId: 'old', alias: 'my-custom-name', displayName: 'Custom Display', wireApi: 'chat-completions', contextWindow: 100, tools: true, vision: false, enabled: false },
      { id: 'other', providerId: 'other', upstreamId: 'same', alias: 'new', displayName: 'Other', wireApi: 'responses', contextWindow: 0, tools: false, vision: false, enabled: true } ];
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ alias: 'my-custom-name', existingModelId: 'existing' });
    expect(result.models[1].alias).toBe('api/new');
    const added = f.catalog.addSelected('api', [{ upstreamId: 'old', alias: 'change-me' }, { upstreamId: 'new' }, { upstreamId: 'third', alias: 'chosen', tools: true }, { upstreamId: 'third' }]);
    expect(added.skipped).toEqual(['old']);
    expect(added.added.map(model => model.alias)).toEqual(['api/new', 'chosen']);
    expect(f.store.batches).toHaveLength(1);
    expect(f.store.models[0]).toMatchObject({ alias: 'my-custom-name', enabled: false });
    expect(f.catalog.addSelected('api', [{ upstreamId: 'new' }])).toEqual({ added: [], skipped: ['new'] });
    expect(f.store.batches).toHaveLength(1);
  });
  it('validates the whole selection before saving and rejects forged IDs or alias collisions', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'a' }, { id: 'b' }] })) as typeof fetch);
    await f.catalog.discover('api');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }, { upstreamId: 'fake' }])).toThrow('最近读取');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a', alias: 'shared' }, { upstreamId: 'b', alias: 'shared' }])).toThrow('已被使用');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a', contextWindow: -1 }])).toThrow('能力参数');
    expect(f.store.batches).toEqual([]);
    expect(f.store.models).toEqual([]);
  });
  it('imports a user-chosen name already used by another source without altering display or upstream names', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'glm-5.3', name: 'GLM 5.3' }] })) as typeof fetch);
    f.store.models = [{ id: 'other', providerId: 'other', upstreamId: 'glm-5.3', alias: 'glm-5.3', displayName: 'GLM 5.3', wireApi: 'responses', contextWindow: 0, tools: true, vision: false, enabled: true }];
    expect((await f.catalog.discover('api')).models[0].alias).toBe('api/glm-5.3');
    expect(f.catalog.addSelected('api', [{ upstreamId: 'glm-5.3', alias: 'glm-5.3' }]).added[0]).toMatchObject({ alias: 'api/glm-5.3', displayName: 'GLM 5.3', upstreamId: 'glm-5.3' });
    expect(f.store.models[0].alias).toBe('glm-5.3');
  });
  it('rejects collisions with an existing same-source qualified route before committing any batch', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'new' }, { id: 'valid' }] })) as typeof fetch);
    f.store.models = [{ id: 'old', providerId: 'api', upstreamId: 'old', alias: 'api/shared', displayName: 'Existing', wireApi: 'responses', contextWindow: 0, tools: true, vision: false, enabled: true }];
    await f.catalog.discover('api');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'valid' }, { upstreamId: 'new', alias: 'shared' }])).toThrow('同一供应商');
    expect(f.store.batches).toEqual([]);
    expect(f.store.models).toHaveLength(1);
  });
  it('suggests distinct local names when different upstream IDs sanitize to the same name', async () => {
    const f = fixture(vi.fn(async () => json({ data: [{ id: 'same model' }, { id: 'same?model' }] })) as typeof fetch);
    expect((await f.catalog.discover('api')).models.map(model => model.alias)).toEqual(['same-model', 'same-model-2']);
    expect(f.catalog.addSelected('api', [{ upstreamId: 'same model' }, { upstreamId: 'same?model' }]).added).toHaveLength(2);
  });
  it('expires and invalidates discoveries on changed config, new failed fetch, or explicit credential change', async () => {
    const fetcher = vi.fn(async () => json({ data: [{ id: 'a' }] }));
    const f = fixture(fetcher as typeof fetch);
    await f.catalog.discover('api'); f.catalog.invalidate('api');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow('目录已过期');
    await f.catalog.discover('api'); f.store.provider.baseUrl = 'https://other.test/v1';
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow('配置已变化');
    await f.catalog.discover('api'); fetcher.mockImplementation(async () => json({}, 401));
    await f.catalog.discover('api');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow();
    fetcher.mockImplementation(async () => json({ data: [{ id: 'a' }] }));
    await f.catalog.discover('api'); vi.useFakeTimers(); vi.setSystemTime(Date.now() + 11 * 60 * 1000);
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'a' }])).toThrow('目录已过期');
  });
  it('keeps the main-process catalog independent of mutations to returned candidates', async () => {
    const f = fixture(); const result = await f.catalog.discover('api');
    result.models[0].upstreamId = 'forged'; result.models[0].displayName = 'Changed Renderer';
    expect(f.catalog.addSelected('api', [{ upstreamId: 'real-model' }]).added[0].displayName).toBe('real-model');
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'forged' }])).toThrow('最近读取');
  });
  it('discovers declared thinking levels from upstream metadata and keeps only known levels', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'string-levels', supported_reasoning_levels: ['low', 'medium', 'high'], default_reasoning_level: 'medium' },
      { id: 'object-levels', supported_reasoning_levels: [{ effort: 'low', description: 'Fast' }, { effort: 'xhigh', description: 'Deep' }], default_reasoning_level: 'low' },
      { id: 'capability-levels', capabilities: { supports: { reasoning_effort: ['minimal', 'max'] } } },
      { id: 'unknown-levels', supported_reasoning_levels: ['low', 'ultra', 'medium'], default_reasoning_level: 'ultra' },
      { id: 'no-levels' },
    ] })) as typeof fetch);
    const result = await f.catalog.discover('api');
    expect(result.models[0]).toMatchObject({ reasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' });
    expect(result.models[1]).toMatchObject({ reasoningEfforts: ['low', 'xhigh'], defaultReasoningEffort: 'low' });
    expect(result.models[2].reasoningEfforts).toEqual(['minimal', 'max']);
    expect(result.models[3].reasoningEfforts).toEqual(['low', 'medium']);
    expect(result.models[3]).not.toHaveProperty('defaultReasoningEffort');
    expect(result.models[4]).not.toHaveProperty('reasoningEfforts');
  });
  it('carries discovered thinking levels into saved models and honors selection overrides', async () => {
    const f = fixture(vi.fn(async () => json({ data: [
      { id: 'declared', supported_reasoning_levels: ['low', 'high'], default_reasoning_level: 'low' },
      { id: 'override', supported_reasoning_levels: ['low', 'high'] },
      { id: 'invalid-default', supported_reasoning_levels: ['low'] },
    ] })) as typeof fetch);
    await f.catalog.discover('api');
    const added = f.catalog.addSelected('api', [{ upstreamId: 'declared' }, { upstreamId: 'override', reasoningEfforts: ['high'], defaultReasoningEffort: 'high' }]);
    expect(added.added[0]).toMatchObject({ reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' });
    expect(added.added[1]).toMatchObject({ reasoningEfforts: ['high'], defaultReasoningEffort: 'high' });
    expect(f.store.batches[0][0]).toMatchObject({ reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'low' });
    expect(() => f.catalog.addSelected('api', [{ upstreamId: 'invalid-default', defaultReasoningEffort: 'high' }])).toThrow('默认思考强度');
    expect(f.store.batches).toHaveLength(1);
  });
});

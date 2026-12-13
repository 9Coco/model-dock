import { afterEach, describe, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import initSqlJs from 'sql.js';
import { Store } from '../src/main/store';
import { buildConfig } from '../src/main/adapters';
import { ApiClient, modelCatalogEndpoint, prepareUpstream } from '../src/main/api-client';
import { ModelCatalog } from '../src/main/catalog';
import { activeToolIds } from '../src/shared/tool-categories';

const codec = {
  encrypt: (s: string) => 'fixture:' + Buffer.from(s).toString('base64'),
  decrypt: (s: string) => {
    if (!s.startsWith('fixture:')) throw new Error('retired credential accessed');
    return Buffer.from(s.slice(8), 'base64').toString();
  },
};
let store: Store;
const root = join(homedir(), 'upgrade-test');
afterEach(() => store?.close());

describe('BYOK upgrade', () => {
  it('adds missing connection columns only once for pre-mode databases', async () => {
    const dir = join(homedir(), 'pre-mode');
    store = await Store.create(dir, codec);
    store.close();
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const path = join(dir, 'modeldock.sqlite');
    const db = new SQL.Database(readFileSync(path));
    db.run("DELETE FROM settings WHERE key='byok-0.5.0'");
    db.run('ALTER TABLE bindings DROP COLUMN mode');
    db.run('ALTER TABLE bindings DROP COLUMN provider_ids');
    writeFileSync(path, db.export());
    db.close();
    store = await Store.create(dir, codec);
    expect(store.listBindings().every(b => b.mode === 'direct' && !b.enabled)).toBe(true);
  });

  it('repairs only the blank official Astra entry once and keeps inactive data private', async () => {
    store = await Store.create(root, codec);
    const openai = store.saveProvider({ ...store.getProvider('openai')!, apiKey: 'fixture-key' });
    const custom = store.saveProvider({ name: 'Other', kind: 'openai-compatible', enabled: true, baseUrl: 'https://example.test/v1', apiKey: 'other-key' });
    const blank = { upstreamId: 'gpt-6.3-astra', displayName: 'My Astra', wireApi: 'responses' as const, enabled: true,
      providerId: openai.id, alias: 'astra', contextWindow: 0, tools: false, vision: false };
    const [repair, manual, other] = store.saveModels([blank, { ...blank, alias: 'custom-budget', contextWindow: 64000 },
      { ...blank, alias: 'same-id', providerId: custom.id }]);
    store.close();
    const SQL = await initSqlJs({ locateFile: file => join(process.cwd(), 'node_modules/sql.js/dist', file) });
    const dbPath = join(root, 'modeldock.sqlite');
    const db = new SQL.Database(readFileSync(dbPath));
    db.run("DELETE FROM settings WHERE key='byok-0.5.0'");
    db.run("INSERT INTO providers(id,name,kind,base_url,enabled,auth_status,note,preset_id) VALUES('legacy','old','codex','','1','ready','','codex-subscription')");
    db.run("INSERT INTO secrets VALUES('legacy','unreadable-archive')");
    db.run("INSERT INTO bindings(id,name,enabled,model_ids,default_model_id,note) VALUES('air','old',1,'[]','','')");
    db.run("UPDATE bindings SET enabled=1,mode='aggregate',provider_ids=?,model_selection='selected',model_ids=?,default_model_id=?,vscode_sync_scope='selected' WHERE id='vscode'",
      [JSON.stringify([openai.id, 'legacy']), JSON.stringify([repair.id, 'missing']), repair.id]);
    db.run("UPDATE bindings SET enabled=1,mode='aggregate',provider_ids=?,model_selection='all' WHERE id='codex'", [JSON.stringify([openai.id, custom.id])]);
    db.run("UPDATE bindings SET enabled=1,provider_ids=?,model_selection='selected',model_ids='[]' WHERE id='opencode'", [JSON.stringify([openai.id])]);
    writeFileSync(dbPath, db.export());
    db.close();

    store = await Store.create(root, codec);
    expect(store.getSecret('legacy')).toBeUndefined();
    expect(store.getProvider('legacy')).toBeUndefined();
    expect(store.listBindings().map(b => b.id).sort()).toEqual([...activeToolIds].sort());
    expect(store.listBindings().find(b => b.id === 'codex')).toMatchObject({ enabled: false, providerIds: [] });
    expect(store.listBindings().find(b => b.id === 'opencode')).toMatchObject({ enabled: false, modelIds: [], modelSelection: 'selected' });
    expect(store.listBindings().find(b => b.id === 'vscode')).toMatchObject({ mode: 'direct', enabled: true, providerIds: ['openai'],
      modelSelection: 'selected', modelIds: [repair.id], defaultModelId: repair.id, vscodeSyncScope: 'managed' });
    expect(store.listModels().find(m => m.id === other.id)?.contextWindow).toBe(0);
    expect(store.listModels().find(m => m.id === manual.id)?.contextWindow).toBe(64000);
    const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
    expect(store.listModels().find(m => m.id === repair.id)).toMatchObject({ alias: repair.alias, displayName: repair.displayName,
      contextWindow: 1050000, maxInputTokens: 922000, maxOutputTokens: 128000, vision: true, tools: true, reasoningEfforts: levels });
    const preview = buildConfig(store, 'vscode').content;
    expect(preview).not.toContain('fixture-key');
    expect(JSON.parse(preview)[0].models).toEqual([expect.objectContaining({ id: blank.upstreamId, apiType: 'responses', vision: true,
      toolCalling: true, contextWindow: 1050000, maxOutputTokens: 128000, supportsReasoningEffort: levels })]);
    expect(existsSync(join(process.env.APPDATA!, 'Code/User/chatLanguageModels.json'))).toBe(false);
    store.saveModel({ ...blank, id: repair.id });
    store.close();
    const archive = new SQL.Database(readFileSync(dbPath));
    expect(archive.exec("SELECT ciphertext FROM secrets WHERE provider_id='legacy'")[0].values).toEqual([['unreadable-archive']]);
    archive.close();
    store = await Store.create(root, codec);
    expect(store.listModels().find(m => m.id === repair.id)?.contextWindow).toBe(0);
  });
});

describe('direct provider discovery', () => {
  it('uses the official Gemini OpenAI compatibility route, preserving custom model names', async () => {
    store = await Store.create(join(homedir(), 'gemini'), codec);
    const provider = store.saveProvider({ ...store.getProvider('gemini')!, apiKey: 'fixture-key' });
    const custom = store.saveProvider({ name: 'Custom', kind: 'openai-compatible', enabled: true, baseUrl: 'https://example.test/v1', apiKey: 'other-key' });
    const urls: string[] = [];
    const catalog = new ModelCatalog(store, new ApiClient(store), { fetch: async (url, init) => {
      urls.push(String(url));
      if (urls.length === 1) expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-key');
      return Response.json({ data: [{ id: 'models/gemini-4-hydrogen' }] });
    } });
    expect((await catalog.discover(provider.id)).models[0]).toMatchObject({ upstreamId: 'gemini-4-hydrogen', wireApi: 'chat-completions', contextWindow: 1048576, maxOutputTokens: 65536 });
    expect((await catalog.discover(custom.id)).models[0].upstreamId).toBe('models/gemini-4-hydrogen');
    expect(urls).toEqual(['https://generativelanguage.googleapis.com/v1beta/openai/models', 'https://example.test/v1/models']);
    expect(prepareUpstream(provider, store.getSecret(provider.id)!, '/v1/chat/completions', {}).url)
      .toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
  });
  it.each(['opencode', 'opencode-go'])('filters %s to compatible endpoints and never sends a key to its public directory', async id => {
    store = await Store.create(join(homedir(), id), codec);
    const provider = store.saveProvider({ ...store.getProvider(id)!, apiKey: 'fixture-key' });
    const rootUrl = 'https://opencode.ai/inference/' + (id === 'opencode-go' ? 'go/' : '');
    const base = rootUrl + 'openai/v1';
    const catalog = new ModelCatalog(store, new ApiClient(store), { fetch: async (url, init) => {
      expect(url).toBe(rootUrl + 'v1/models');
      expect(new Headers(init?.headers).has('authorization')).toBe(false);
      const chat = { 'chat-completions': { base_url: base } };
      return Response.json({ data: [
        { id: 'chat', type: 'chat', api: chat, limit: { context: 200000, input: 160000, output: 32000 },
          modalities: { input: ['text', 'image/png'] }, capabilities: { tools: { supported: true }, reasoning: { supported: true } } },
        { id: 'resp', type: 'chat', recommended_api: 'responses', api: { ...chat, responses: { base_url: base } } },
        { id: 'sonnet', type: 'chat', api: { messages: { base_url: rootUrl + 'anthropic/v1' } } },
        { id: 'other', type: 'chat', api: { responses: { base_url: 'https://untrusted.test' } } },
        { id: 'audio', type: 'audio', api: chat },
      ] });
    } });
    const result = await catalog.discover(id);
    expect(result.models).toHaveLength(3);
    expect(result.models).toContainEqual(expect.objectContaining({ upstreamId: 'chat', contextWindow: 200000, vision: true, tools: true, thinking: true }));
    expect(catalog.addSelected(id, [{ upstreamId: 'resp' }]).added[0].wireApi).toBe('responses');
    expect(prepareUpstream(provider, store.getSecret(id)!, '/v1/responses', {}).url).toBe(base + '/responses');
    const sonnet = catalog.addSelected(id, [{ upstreamId: 'sonnet' }]).added[0];
    expect(sonnet.wireApi).toBe('messages');
    const message = prepareUpstream(provider, store.getSecret(id)!, '/v1/messages', {});
    expect(message.url).toBe(rootUrl + 'anthropic/v1/messages');
    expect(message.headers.Authorization).toBe('Bearer fixture-key');
    for (const tool of ['claude-code', 'vscode', 'copilot-cli', 'codex'] as const) {
      const binding = store.listBindings().find(b => b.id === tool)!;
      store.saveBinding({ ...binding, enabled: true, providerIds: [id], modelSelection: 'all' });
      const preview = buildConfig(store, tool).content;
      if (tool === 'codex') expect(preview).not.toContain('sonnet');
      else {
        expect(preview).toContain(rootUrl + 'anthropic');
        expect(preview).toContain('sonnet');
        if (tool === 'claude-code') expect(preview).not.toContain('resp');
      }
    }
    expect(modelCatalogEndpoint({ ...provider, baseUrl: 'https://example.test/v1' })).toBe('https://example.test/v1/models');
  });
});

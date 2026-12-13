import { describe, expect, it } from 'vitest';
import type { Model, Provider, ToolBinding, ToolId } from '../src/shared/types';
import { bindingConnectionPolicy, resolveBindingModels } from '../src/shared/bindings';

function provider(id: string, kind: Provider['kind'] = 'openai-compatible', enabled = true): Provider {
  return { id, name: id, kind, baseUrl: `https://${id}.example.test/v1`, enabled, hasSecret: true, authStatus: 'ready', note: '' };
}
function model(id: string, providerId: string, enabled = true): Model {
  return { id, providerId, upstreamId: `upstream-${id}`, alias: `alias-${id}`, displayName: id, wireApi: 'responses', contextWindow: 0, tools: false, vision: false, enabled };
}
function binding(id: ToolId = 'codex', patch: Partial<ToolBinding> = {}): ToolBinding {
  return { id, name: id, enabled: true, mode: 'direct', providerIds: ['a', 'b'], modelIds: [], defaultModelId: '', note: '', ...patch };
}
const providers = [provider('a'), provider('b')];
const models = [model('a-1','a'), model('a-2','a'), model('b-1','b')];

describe('direct BYOK', () => {
  it.each(['opencode', 'opencode-desktop', 'vscode', 'copilot', 'copilot-cli', 'junie'] as const)('%s isolates sources and keeps exact empty filters', id => {
    const selected = binding(id, { modelSelection: 'selected', modelIds: ['a-2','b-1'] });
    expect(bindingConnectionPolicy(selected, models, providers).groups).toEqual([
      { connection: 'direct-api', providerIds: ['a'], modelIds: ['a-2'] },
      { connection: 'direct-api', providerIds: ['b'], modelIds: ['b-1'] },
    ]);
    expect(resolveBindingModels({ ...selected, providerIds: ['b'] }, models, providers)).toEqual([models[2]]);
    expect(resolveBindingModels({ ...selected, modelIds: [] }, models, providers)).toEqual([]);
    expect(resolveBindingModels({ ...selected, enabled: false }, models, providers)).toEqual([]);
  });
  it.each(['codex', 'claude-code'] as const)('%s never silently chooses one of two suppliers', id => {
    expect(() => bindingConnectionPolicy(binding(id, {}), models, providers)).toThrow('单供应商');
  });
  it('respects client protocol support', () => {
    const messages = { ...models[0], wireApi: 'messages' as const };
    for (const id of ['claude-code', 'vscode', 'copilot-cli'] as const) {
      expect(resolveBindingModels(binding(id, { providerIds: ['a'] }), [messages], providers)).toEqual([messages]);
    }
    for (const id of ['codex', 'copilot', 'junie'] as const) {
      expect(resolveBindingModels(binding(id, { providerIds: ['a'] }), [messages], providers)).toEqual([]);
    }
  });
});

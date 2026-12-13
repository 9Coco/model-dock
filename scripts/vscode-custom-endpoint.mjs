// Offline integration probe for the installed VS Code Copilot Chat 0.78.0.
// Run only the reviewed custom-endpoint methods with synthetic BYOK settings.
// No extension activation, native VS Code state, credential storage or HTTP.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import vm from 'node:vm';
import { build } from 'esbuild';

export async function verifyCustomEndpoints(extract, hash) {
  assert.equal(hash, 'ca8267e175bd0f91dcc764fd912464eaf649e12ad0cb0340d6875737c9ffc2fc',
    'Review the new extension bundle before running the offline probe.');
  const outfile = resolve('work/vscode-client-check/adapters.cjs');
  mkdirSync(dirname(outfile), { recursive: true });
  await build({ entryPoints: ['src/main/adapters.ts'], outfile, bundle: true, platform: 'node', format: 'cjs', packages: 'external' });
  const { vsCodeModelConfig } = createRequire(import.meta.url)(outfile);

  // Substitute the service constructor only. The actual endpoint constructor,
  // header sanitizer, URL resolution and effort serialization are extracted.
  const methods = [
    extract('function N0n(', 'function Sj('),
    extract('function TRi(', 'function tSn('),
    extract('function LRi(', 'var mB=class'),
    'const H = { Advanced: { ReasoningEffortOverride: "override" } };',
    'class nu { constructor(metadata) { this.modelMetadata = metadata; this.getAnthropicBetaHeader = () => ({}); this.supportsReasoningEffort = metadata.capabilities.supports.reasoning_effort; this._configurationService = {getConfig() {}}; }',
    extract('get useResponsesApi(){return this.modelMetadata', 'get useWebSocketResponsesApi()'), '}',
    extract('var ol=class extends nu', ';ol=B('), ';',
    extract('var EL=class extends ol', ';EL=B('), ';',
    'const provider = { _name: "customendpoint", _instantiationService: { createInstance(klass, ...args) { return new klass(...args); } },',
    extract('async createOpenAIEndPoint(e){let n=e.configuration?.models?.find', 'getModelsBaseUrl(e)'), '};',
    'provider',
  ];
  const context = vm.createContext({}, { codeGeneration: { strings: false, wasm: false } });
  const provider = vm.runInContext(methods.join('\n'), context, { timeout: 5000 });
  const checks = [];
  const specs = JSON.parse(readFileSync('src/shared/model-specs-data.json', 'utf8')).records;
  for (const [id, presetId, baseUrl, wireApi] of [
    ['deepseek-v4-pro', 'deepseek', 'https://api.deepseek.com', 'chat-completions'],
    ['claude-fixture', 'anthropic', 'https://api.anthropic.com', 'messages'],
    ['gpt-6.3-astra', 'openai', 'https://api.openai.com/v1', 'responses'],
  ]) {
    const source = { id: presetId, name: presetId, kind: 'openai-compatible', messagesAuth: 'api-key', presetId, baseUrl, enabled: true, hasSecret: true };
    const model = { id, providerId: source.id, upstreamId: id, alias: id, displayName: id, enabled: true,
      contextWindow: 65536, maxOutputTokens: 8192, wireApi, tools: true, vision: false, thinking: true, reasoningEfforts: ['high'] };
    if (presetId === 'openai') Object.assign(model, specs.find(record => record.ids.includes(id)));
    const entry = vsCodeModelConfig(model, baseUrl, 'synthetic-key', source);
    const endpoint = await provider.createOpenAIEndPoint({
      ...entry, capabilities: { toolCalling: entry.toolCalling }, configuration: { models: [entry] },
    });
    assert.equal(endpoint.urlOrRequestMetadata, entry.url);
    assert.equal(endpoint.useResponsesApi, wireApi === 'responses');
    assert.equal(endpoint.useMessagesApi, wireApi === 'messages');
    assert.equal(endpoint.modelMetadata.capabilities.supports.tool_calls, true);
    assert.equal(endpoint.modelMetadata.capabilities.limits.max_prompt_tokens, model.contextWindow - model.maxOutputTokens);
    const auth = Object.entries(endpoint.getExtraHeaders()).filter(([name]) => ['authorization', 'x-api-key'].includes(name.toLowerCase()));
    assert.equal(auth.length, 1);
    assert.equal(auth[0][1], wireApi === 'messages' ? 'synthetic-key' : 'Bearer synthetic-key');
    const body = {};
    endpoint._applyReasoningEffort(body, { modelCapabilities: { reasoningEffort: 'high' } });
    assert.deepEqual(JSON.parse(JSON.stringify(body)), wireApi === 'responses' ? { reasoning: { effort: 'high' } } : wireApi === 'messages' ? { output_config: { effort: 'high' } } : { reasoning_effort: 'high' });
    checks.push({ id, wireApi, requestHeaders: true, reasoningEffort: true, toolCalling: true, contextLimits: true });
  }
  return { checks, scope: 'ModelDock serializer through extracted installed-client methods with synthetic credentials. No GUI or live inference.' };
}

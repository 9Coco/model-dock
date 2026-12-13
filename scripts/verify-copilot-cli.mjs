/**
 * Run a locally installed Copilot CLI against a synthetic, loopback-only
 * provider. No login, paid inference, model flag or real user profile.
 * node scripts/verify-copilot-cli.mjs <absolute-executable> [absolute-cli-dist-dir]
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { isAbsolute, join, resolve } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';

const [executable, distribution] = process.argv.slice(2);
if (!executable || !isAbsolute(executable) || distribution && !isAbsolute(distribution)) {
  throw new Error('Pass the absolute path of an installed Copilot CLI and optionally its local distribution directory.');
}
const out = resolve('work/copilot-cli-check');
mkdirSync(out, { recursive: true });
const runRoot = mkdtempSync(join(out, 'native-'));
for (const key of Object.keys(process.env)) {
  if (/^(COPILOT_|GITHUB_|GH_|XDG_|CODEX_|CLAUDE_|JUNIE_|OPENCODE_)/i.test(key)) delete process.env[key];
}
Object.assign(process.env, {
  USERPROFILE: runRoot, HOME: runRoot, APPDATA: join(runRoot, 'roaming'), LOCALAPPDATA: join(runRoot, 'local'),
});
assert.equal(homedir(), runRoot, 'Refusing to run against a real home directory');
const bundle = join(runRoot, 'adapter.mjs');
await build({
  stdin: { contents: `export { Store } from './src/main/store';
    export { applyCopilotCliConfig, buildCopilotCliConfig, copilotCliConfigTargets } from './src/main/copilot-cli-config';`,
    resolveDir: process.cwd() },
  outfile: bundle, bundle: true, platform: 'node', format: 'esm', packages: 'external',
});
const { Store, applyCopilotCliConfig, buildCopilotCliConfig, copilotCliConfigTargets } = await import(pathToFileURL(bundle).href);
const marker = 'READONLY_MEMORY_42';
const fixtureTool = join(runRoot, 'fixture.mjs');
writeFileSync(fixtureTool, `
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const q = JSON.parse(line);
  if (q.id === undefined) return;
  const send = payload => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: q.id, ...payload }) + '\\n');
  if (q.method === 'initialize') return send({ result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fixture', version: '1' } } });
  if (q.method === 'tools/list') return send({ result: { tools: [{ name: 'read_fixture', description: 'Read a fixed in-memory marker.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }] } });
  if (q.method === 'tools/call' && q.params?.name === 'read_fixture') return send({ result: { content: [{ type: 'text', text: '${marker}' }] } });
  send({ error: { code: -32601, message: 'Unavailable fixture method' } });
});`);

function completedResponse(model, output, id) {
  return { id, object: 'response', created_at: 1, model, status: 'completed', output, tools: [], tool_choice: 'auto', parallel_tool_calls: true,
    error: null, incomplete_details: null, instructions: null, metadata: {}, previous_response_id: null, reasoning: { effort: null, summary: null },
    store: false, temperature: 1, text: { format: { type: 'text' } }, top_p: 1, truncation: 'disabled', user: null,
    usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } };
}
function responses(body, call, name, serial) {
  const id = `resp_fixture_${serial}`, item = call
    ? { id: `fc_fixture_${serial}`, type: 'function_call', call_id: 'call_fixture', name, arguments: '{}', status: 'completed' }
    : { id: `msg_fixture_${serial}`, type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text: 'OK', annotations: [] }] };
  const complete = completedResponse(body.model, [item], id);
  const events = [
    { type: 'response.created', response: { ...complete, output: [], status: 'in_progress' } },
    { type: 'response.in_progress', response: { ...complete, output: [], status: 'in_progress' } },
    { type: 'response.output_item.added', output_index: 0, item: call ? { ...item, arguments: '', status: 'in_progress' } : { ...item, content: [], status: 'in_progress' } },
  ];
  if (call) events.push(
    { type: 'response.function_call_arguments.delta', output_index: 0, item_id: item.id, delta: '{}' },
    { type: 'response.function_call_arguments.done', output_index: 0, item_id: item.id, arguments: '{}' },
  ); else events.push(
    { type: 'response.content_part.added', output_index: 0, content_index: 0, item_id: item.id, part: { type: 'output_text', text: '', annotations: [] } },
    { type: 'response.output_text.delta', output_index: 0, content_index: 0, item_id: item.id, delta: 'OK' },
    { type: 'response.output_text.done', output_index: 0, content_index: 0, item_id: item.id, text: 'OK' },
    { type: 'response.content_part.done', output_index: 0, content_index: 0, item_id: item.id, part: item.content[0] },
  );
  events.push({ type: 'response.output_item.done', output_index: 0, item }, { type: 'response.completed', response: complete });
  return events.map((event, sequence_number) => `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`).join('');
}
function chat(body, call, name, serial) {
  const chunks = call ? [
    { delta: { role: 'assistant', content: null, tool_calls: [{ index: 0, id: 'call_fixture', type: 'function', function: { name, arguments: '{}' } }] }, finish_reason: null },
    { delta: {}, finish_reason: 'tool_calls' },
  ] : [{ delta: { role: 'assistant', content: 'OK' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }];
  return chunks.map((chunk, index) => `data: ${JSON.stringify({ id: `chatcmpl_fixture_${serial}`, object: 'chat.completion.chunk', created: 1, model: body.model,
    choices: [{ index: 0, ...chunk }], ...(index === chunks.length - 1 ? { usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 } } : {}) })}\n\n`).join('') + 'data: [DONE]\n\n';
}
function messages(body, call, name, serial) {
  const events = [
    { type: 'message_start', message: { id: `msg_fixture_${serial}`, type: 'message', role: 'assistant', content: [], model: body.model, stop_reason:null, stop_sequence:null, usage:{input_tokens:10,output_tokens:1} } },
    { type: 'content_block_start', index: 0, content_block: call ? {type:'tool_use',id:'toolu_fixture',name,input:{}} : {type:'text',text:''} },
    { type: 'content_block_delta', index: 0, delta: call ? {type:'input_json_delta',partial_json:'{}'} : {type:'text_delta',text:'OK'} },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta:{stop_reason:call?'tool_use':'end_turn',stop_sequence:null},usage:{output_tokens:5} },
    { type: 'message_stop' }
  ];
  return events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
async function runCase(wireApi) {
  const root = join(runRoot, wireApi), home = join(root, 'home'), project = join(root, 'project');
  const copilotHome = join(home, '.copilot'), providersConfig = join(copilotHome, 'providers.json');
  mkdirSync(copilotHome, { recursive: true });
  mkdirSync(project, { recursive: true });
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (/^(SYSTEMROOT|WINDIR|COMSPEC|PATHEXT|PATH|TEMP|TMP)$/i.test(name)) env[name] = value;
  }
  Object.assign(env, {
    USERPROFILE: home, HOME: home, COPILOT_HOME: copilotHome, COPILOT_PROVIDERS_CONFIG: providersConfig,
    APPDATA: join(home, 'roaming'), LOCALAPPDATA: join(home, 'local'), COPILOT_CACHE_HOME: join(root, 'cache'),
    COPILOT_OFFLINE: 'true', COPILOT_AUTO_UPDATE: 'false', NO_PROXY: '127.0.0.1,localhost',
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9',
    ...(distribution ? { COPILOT_CLI_DIST_DIR: distribution } : {}),
  });
  // Guard both the child process and any accidental fallback to environment
  // defaults inside this short-lived verifier. No path reaches a real profile.
  Object.assign(process.env, env);
  assert.equal(homedir(), home, 'Fixture home was not selected');
  const options = { copilotHome, providersConfig };
  const settingsPath = join(copilotHome, 'settings.json');
  assert.deepEqual(copilotCliConfigTargets(home, options), { providersPath: providersConfig, settingsPath });
  writeFileSync(settingsPath, JSON.stringify({ autoUpdate: false, ide: { autoConnect: false }, remoteExport: false, disableAllHooks: true, memory: false }));
  const version = execFileSync(executable, ['--version'], { cwd: project, env, windowsHide: true, encoding: 'utf8', timeout: 10000 }).trim().split(/\r?\n/)[0];
  const key = 'synthetic-cli-fixture', upstreamId = wireApi === 'responses' ? 'gpt-6.3-astra' : `fixture-${wireApi}`;
  const expectedPath = wireApi === 'messages' ? '/v1/messages' : wireApi === 'responses' ? '/v1/responses' : '/v1/chat/completions';
  const hits = [];
  let serverFailure;
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const names = body.tools.map(tool => tool.function?.name ?? tool.name);
      assert.deepEqual(names, ['fixture-read_fixture']);
      assert.equal(req.url.split('?')[0], expectedPath);
      assert.equal(wireApi === 'messages' ? req.headers['x-api-key'] : req.headers.authorization, wireApi === 'messages' ? key : `Bearer ${key}`);
      assert.equal(body.model, upstreamId);
      assert.equal(body.stream, true);
      const received = JSON.stringify(body.messages ?? body.input ?? []).includes(marker);
      assert.equal(received, hits.length === 1);
      hits.push(received);
      const serialize = wireApi === 'messages' ? messages : wireApi === 'responses' ? responses : chat;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(serialize(body, !received, names[0], hits.length));
    } catch (error) {
      serverFailure = error;
      if (!res.headersSent) res.writeHead(400);
      res.end('{}');
    }
  });
  await new Promise((done, reject) => server.once('error', reject).listen(0, '127.0.0.1', done));
  let store;
  try {
    store = await Store.create(join(root, 'store'));
    const provider = store.saveProvider({ name: 'Fixture', kind: 'openai-compatible', messagesAuth: 'api-key',
      baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKey: key, enabled: true });
    const model = store.saveModel({ providerId: provider.id, upstreamId, alias: 'private-alias', displayName: 'Fixture model', wireApi,
      contextWindow: 1050000, maxInputTokens: 922000, maxOutputTokens: 128000, reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max'],
      tools: true, vision: false, enabled: true });
    const binding = store.listBindings().find(item => item.id === 'copilot-cli');
    assert.ok(binding);
    store.saveBinding({ ...binding, enabled: true, mode: 'direct', providerIds: [provider.id], modelSelection: 'selected', modelIds: [model.id], defaultModelId: model.id });
    assert.ok(!buildCopilotCliConfig(store, false, home, options).content.includes(key));
    const target = applyCopilotCliConfig(store, join(root, 'backups'), home, options);
    assert.equal(target, providersConfig);
    const registry = JSON.parse(readFileSync(target, 'utf8'));
    assert.equal(registry.models[0].id, upstreamId);
    assert.equal(registry.models[0].maxContextWindowTokens, 1050000);
    const mcp = JSON.stringify({ mcpServers: { fixture: { type: 'local', command: process.execPath, args: [fixtureTool], tools: ['*'] } } });
    const args = ['--disable-builtin-mcps', '--no-custom-instructions', '--no-remote-export', '--no-ask-user', '--log-level', 'none', '--additional-mcp-config', mcp,
      '--available-tools=fixture-read_fixture', '--allow-tool=fixture', '--deny-tool=shell', '--deny-tool=write', '--deny-tool=read', '--trust-folder',
      '--stream', 'on', '--silent', '--prompt', 'Reply OK after the fixed in-memory connection check.'];
    const child = spawn(executable, args, { cwd: project, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => stdout += chunk);
    child.stderr.on('data', chunk => stderr += chunk);
    const timeout = setTimeout(() => child.kill(), 30000);
    let code;
    try { code = await new Promise((done, reject) => { child.once('error', reject); child.once('close', done); }); }
    finally { clearTimeout(timeout); }
    if (serverFailure) throw serverFailure;
    assert.equal(code, 0, `Copilot CLI failed, protocol ${wireApi}, exit ${code}`);
    assert.equal(stdout.trim(), 'OK');
    assert.deepEqual(hits, [false, true]);
    return { version, wireApi, upstreamId, requests: hits.length, authAndProtocolVerified: true, toolRoundTrip: true, stderrEmpty: !stderr.trim() };
  } finally {
    store?.close();
    server.closeAllConnections();
    await new Promise(done => server.close(done));
  }
}

const cases = [];
for (const api of ['chat-completions', 'responses', 'messages']) cases.push(await runCase(api));
const result = JSON.stringify({ liveProviderInference: false, cases }, null, 2);
writeFileSync(join(runRoot, 'result.json'), result);
console.log(result);

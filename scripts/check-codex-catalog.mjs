// Verify our native catalog with the selected Codex app-server, using only a
// synthetic key and an isolated profile. No login, completion or model request.
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { build } from 'esbuild';

const executable = process.argv[2];
if (!executable) throw new Error('Pass the path to an installed codex executable.');
const output = resolve('work/codex-native-client');
mkdirSync(output, { recursive: true });
const profile = mkdtempSync(join(output, 'profile-'));
const outfile = join(profile, 'adapters.cjs');
await build({ entryPoints: ['src/main/adapters.ts'], bundle: true, packages: 'external', platform: 'node', format: 'cjs', target: 'node24', outfile });
const { applyConfig } = createRequire(import.meta.url)(outfile);
const upstreamId = 'gpt-6.3-astra';
const entry = JSON.parse(readFileSync('src/shared/model-specs-data.json', 'utf8')).records.find(record => record.ids.includes(upstreamId));
if (!entry?.reasoningEfforts?.length || !entry.defaultReasoningEffort) throw new Error('Missing GPT-6.3 catalog defaults.');
const provider = { id: 'fixture', name: 'Fixture', baseUrl: 'https://codex-fixture.invalid/v1',
  kind: 'openai-compatible', enabled: true, hasSecret: true, authStatus: 'ready' };
const model = { ...entry, id: 'test-model', providerId: provider.id, alias: 'fixture-alias', upstreamId,
  displayName: 'ModelDock Native Test', wireApi: 'responses', enabled: true };
const store = {
  listModels: () => [model], listProviders: () => [provider], getProvider: () => provider, getSecret: () => ({ apiKey: 'synthetic-only' }),
  listBindings: () => [{ id: 'codex', name: 'Codex', enabled: true, mode: 'direct', providerIds: [provider.id], modelIds: [model.id], defaultModelId: model.id, note: '' }],
};
applyConfig(store, 'codex', profile, join(profile, 'backups'), profile);
const env = { CODEX_HOME: join(profile, '.codex'), HOME: profile, USERPROFILE: profile, APPDATA: join(profile, 'Roaming'), LOCALAPPDATA: join(profile, 'Local') };
for (const [key, value] of Object.entries(process.env)) {
  if (/^(path|pathext|systemroot|comspec|windir|temp|tmp|lang|lc_all|shell|programfiles|programfiles\(x86\))$/i.test(key)) env[key] = value;
}
const child = spawn(executable, ['app-server'], { cwd: profile, env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
let finished = false;
function finish(ok, message, fields = {}) {
  if (finished) return;
  finished = true;
  clearTimeout(deadline);
  child.stdin.destroy();
  child.stdout.destroy();
  child.kill();
  const result = { ok, message, profile, ...fields, liveProviderInferenceTested: false };
  writeFileSync(join(profile, 'result.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result));
  process.exitCode = ok ? 0 : 1;
}
const deadline = setTimeout(() => finish(false, 'Codex model/list timed out'), 20000);
child.on('error', () => finish(false, 'Codex could not be started'));
child.on('close', () => finish(false, 'Codex terminated before model/list'));
child.stdin.on('error', () => finish(false, 'Codex app-server pipe failed'));
function send(value) { child.stdin.write(JSON.stringify(value) + '\n'); }
createInterface({ input: child.stdout }).on('line', line => {
  let value;
  try { value = JSON.parse(line); } catch { return; }
  if (value.id === 1) {
    if (value.error) return finish(false, 'Codex initialization failed');
    send({ method: 'initialized' });
    send({ id: 2, method: 'model/list', params: {} });
  }
  if (value.id === 2) {
    const rows = value.result?.data ?? value.result?.models ?? [];
    const row = rows.find(item => item.model === upstreamId && item.displayName?.includes(model.displayName));
    if (value.error || !row) return finish(false, 'Custom catalog not loaded by Codex');
    const efforts = row.supportedReasoningEfforts?.map(item => item.reasoningEffort);
    const ok = JSON.stringify(efforts) === JSON.stringify(entry.reasoningEfforts) && row.defaultReasoningEffort === entry.defaultReasoningEffort;
    finish(ok, ok ? 'Codex parsed ModelDock catalog and reasoning levels' : 'Reasoning effort mismatch',
      { model: row.model, efforts, defaultEffort: row.defaultReasoningEffort });
  }
});
send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'modeldock-local-test', version: '0.1.0' } } });

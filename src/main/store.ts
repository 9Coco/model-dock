import initSqlJs, { type Database, type SqlJsStatic } from 'sql.js';
import { createRequire } from 'node:module';
import { mkdirSync, existsSync, readFileSync, writeFileSync, renameSync, chmodSync, openSync, closeSync, fsyncSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import type { Provider, ProviderInput, ProviderSecret, Model, ModelInput, ToolBinding, ToolId } from '../shared/types';
import { isReasoningEffort, MODEL_SPEC_FIELDS, modelSpecs, sanitizeReasoningEfforts } from '../shared/types';
import { providerPresets, presetById } from '../shared/presets';
import { lookupModelMetadata } from '../shared/model-metadata';
import { resolveBindingModels } from '../shared/bindings';
import { supportsMultipleSources } from '../shared/tool-capabilities';
import { normalizeApiKey } from './credentials';
import { providerIdentity, type ProviderDuplicateGroup, type ProviderMergeResult } from '../shared/provider-duplicates';
import { suggestModelAlias } from '../shared/model-names';
import { retryPrivateFileOperation } from './private-file';

export interface SecretCodec { encrypt(text: string): string; decrypt(text: string): string }
/** Main-only opaque rollback handle; raw encrypted rows remain inside Store. */
export interface ProviderRemovalCheckpoint {
  id: string;
  providerId: string;
  backupPath: string;
  affectedToolIds: ToolId[];
  beforeBindings: ToolBinding[];
  afterBindings: ToolBinding[];
}
interface ProviderRemovalData {
  checkpoint: ProviderRemovalCheckpoint;
  provider: Record<string, unknown>;
  secret?: Record<string, unknown>;
  models: Record<string, unknown>[];
  authKeys: string[];
  authRows: Record<string, unknown>[];
  bindingsBefore: Record<string, unknown>[];
  bindingsAfter: Record<string, unknown>[];
}
const TOOL_NAMES: Record<ToolId, string> = {
  codex: 'Codex', opencode: 'OpenCode TUI', 'opencode-desktop': 'OpenCode Desktop',
  vscode: 'VS Code', copilot: 'GitHub Copilot', 'copilot-cli': 'Copilot CLI', 'claude-code': 'Claude Code', junie: 'Junie',
};
// Never reinterpret a retired account's credentials as a BYOK API key. The same
// predicate protects reads, mutations, duplicate handling and model ownership.
const apiSource = "providers.kind='openai-compatible' AND providers.preset_id IN (" +
  providerPresets.map(preset => "'" + preset.id + "'").join(',') + ')';
let sqlPromise: Promise<SqlJsStatic> | undefined;

/** HTTP is allowed only for a local upstream; credentials never belong in a URL. */
export function validateUpstreamUrl(value: string): string {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new Error('上游地址不是有效 URL。'); }
  if (url.username || url.password || url.search || url.hash) throw new Error('上游地址不能包含凭据、查询参数或片段。');
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) throw new Error('上游必须使用 HTTPS，或本机回环 HTTP 地址。');
  return url.toString().replace(/\/+$/, '');
}

function text(value: unknown, label: string, max = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > max || /[\x00-\x1f\x7f]/.test(value)) throw new Error(`${label}无效。`);
  return value.trim();
}
function id(value: unknown): string { const result = text(value, 'ID', 100); if (!/^[a-zA-Z0-9_-]+$/.test(result)) throw new Error('ID 无效。'); return result; }
const plainCodec: SecretCodec = { encrypt: s => s, decrypt: s => s };

export class Store {
  private closed = false;
  private readonly providerRemovals = new Map<string, ProviderRemovalData>();
  private constructor(private db: Database, readonly dataDir: string, private codec: SecretCodec, private SQL: SqlJsStatic) {}

  static async create(dataDir: string, codec: SecretCodec = plainCodec): Promise<Store> {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    if (process.platform !== 'win32') chmodSync(dataDir, 0o700);
    const require = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
    sqlPromise ??= initSqlJs({ locateFile: file => require.resolve(`sql.js/dist/${file}`) });
    const SQL = await sqlPromise;
    const filename = join(dataDir, 'modeldock.sqlite');
    const db = existsSync(filename) ? new SQL.Database(readFileSync(filename)) : new SQL.Database();
    const store = new Store(db, dataDir, codec, SQL);
    try {
      db.run(`PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS providers(id TEXT PRIMARY KEY,name TEXT NOT NULL,kind TEXT NOT NULL,base_url TEXT NOT NULL,enabled INTEGER NOT NULL,auth_status TEXT NOT NULL,note TEXT NOT NULL,preset_id TEXT NOT NULL DEFAULT 'custom',messages_auth TEXT NOT NULL DEFAULT 'bearer',claude_base_url TEXT NOT NULL DEFAULT '');
      CREATE TABLE IF NOT EXISTS secrets(provider_id TEXT PRIMARY KEY REFERENCES providers(id) ON DELETE CASCADE,ciphertext TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS models(id TEXT PRIMARY KEY,provider_id TEXT NOT NULL REFERENCES providers(id) ON DELETE CASCADE,upstream_id TEXT NOT NULL,alias TEXT NOT NULL UNIQUE,display_name TEXT NOT NULL,wire_api TEXT NOT NULL,context_window INTEGER NOT NULL,tools INTEGER NOT NULL,vision INTEGER NOT NULL,enabled INTEGER NOT NULL,reasoning_efforts TEXT NOT NULL DEFAULT '[]',default_reasoning_effort TEXT,specs_json TEXT NOT NULL DEFAULT '{}');
      CREATE TABLE IF NOT EXISTS bindings(id TEXT PRIMARY KEY,name TEXT NOT NULL,enabled INTEGER NOT NULL,model_ids TEXT NOT NULL,default_model_id TEXT NOT NULL,note TEXT NOT NULL,mode TEXT NOT NULL DEFAULT 'direct',provider_ids TEXT,model_selection TEXT,vscode_sync_scope TEXT NOT NULL DEFAULT 'managed',copilot_sync_scope TEXT NOT NULL DEFAULT 'managed',claude_disable_telemetry INTEGER NOT NULL DEFAULT 1);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);`);
      store.migrateSchema();
      if (!store.one("SELECT value FROM settings WHERE key='initialized'")) {
        // Existing databases keep their accounts exactly as stored. Templates are
        // seeded only for an empty, never-initialized store.
        if (!store.one('SELECT id FROM providers LIMIT 1')) for (const preset of providerPresets.filter(p => p.id !== 'custom' && p.category === 'api')) {
          db.run('INSERT INTO providers(id,name,kind,base_url,enabled,auth_status,note,preset_id,messages_auth) VALUES(?,?,?,?,?,?,?,?,?)', [preset.id, preset.name, preset.kind, preset.baseUrl, 1, 'missing', preset.note, preset.id, preset.id === 'anthropic' ? 'api-key' : 'bearer']);
        }
        db.run('INSERT INTO settings(key,value) VALUES(?,?)', ['initialized', '1']);
      }
      for (const [tool, name] of Object.entries(TOOL_NAMES)) {
        db.run("INSERT OR IGNORE INTO bindings(id,name,enabled,model_ids,default_model_id,note,mode,provider_ids) VALUES(?,?,0,'[]','','','direct','[]')", [tool, name]);
      }
      store.migrateByok();
      store.persist();
      return store;
    } catch (error) { try { db.close(); } catch { /* Preserve the initialization failure. */ } throw error; }
  }

  private migrateSchema(): void {
    const providerColumns = this.rows('PRAGMA table_info(providers)').map(row => String(row.name));
    const bindingColumns = this.rows('PRAGMA table_info(bindings)').map(row => String(row.name));
    const modelColumns = this.rows('PRAGMA table_info(models)').map(row => String(row.name));
    this.db.run('BEGIN');
    try {
      // Model metadata only; client configs receive thinking levels on explicit sync.
      if (!modelColumns.includes('reasoning_efforts')) this.db.run("ALTER TABLE models ADD COLUMN reasoning_efforts TEXT NOT NULL DEFAULT '[]'");
      if (!modelColumns.includes('default_reasoning_effort')) this.db.run('ALTER TABLE models ADD COLUMN default_reasoning_effort TEXT');
      // 修改点：仅新增内部规格容器，不改旧上下文/能力，也不触发客户端配置同步。
      if (!modelColumns.includes('specs_json')) this.db.run("ALTER TABLE models ADD COLUMN specs_json TEXT NOT NULL DEFAULT '{}'");
      if (!providerColumns.includes('preset_id')) {
        this.db.run("ALTER TABLE providers ADD COLUMN preset_id TEXT NOT NULL DEFAULT 'custom'");
        for (const row of this.rows('SELECT id,kind,base_url FROM providers')) {
          const preset = providerPresets.find(item => item.baseUrl && item.kind === row.kind && item.baseUrl === String(row.base_url).replace(/\/+$/, ''));
          // Recognize confirmed presets without rewriting any endpoint or secret;
          // unmatched/custom connections retain the custom label.
          this.db.run('UPDATE providers SET preset_id=? WHERE id=?', [preset?.id ?? 'custom', String(row.id)]);
        }
      }
      if (!providerColumns.includes('messages_auth')) this.db.run("ALTER TABLE providers ADD COLUMN messages_auth TEXT NOT NULL DEFAULT 'bearer'");
      if (!bindingColumns.includes('mode')) this.db.run("ALTER TABLE bindings ADD COLUMN mode TEXT NOT NULL DEFAULT 'direct'");
      // 修改点：只迁移 ModelDock 内部选项，启动时不写入 Claude Code 配置。
      if (!bindingColumns.includes('claude_disable_telemetry')) this.db.run('ALTER TABLE bindings ADD COLUMN claude_disable_telemetry INTEGER NOT NULL DEFAULT 1');
      if (!bindingColumns.includes('provider_ids')) this.db.run('ALTER TABLE bindings ADD COLUMN provider_ids TEXT');
      // NULL retains legacy empty-all/nonempty-filter semantics. No external
      // configuration changes and no expansion of an existing model selection.
      if (!bindingColumns.includes('model_selection')) this.db.run('ALTER TABLE bindings ADD COLUMN model_selection TEXT');
      if (!bindingColumns.includes('vscode_sync_scope')) this.db.run("ALTER TABLE bindings ADD COLUMN vscode_sync_scope TEXT NOT NULL DEFAULT 'managed'");
      if (!bindingColumns.includes('copilot_sync_scope')) this.db.run("ALTER TABLE bindings ADD COLUMN copilot_sync_scope TEXT NOT NULL DEFAULT 'managed'");
      for (const row of this.rows('SELECT id,model_ids FROM bindings WHERE provider_ids IS NULL')) {
        const modelIds = JSON.parse(String(row.model_ids)) as string[];
        const providerIds = [...new Set(modelIds.flatMap(modelId => {
          const model = this.one('SELECT provider_id FROM models WHERE id=?', [modelId]);
          return model ? [String(model.provider_id)] : [];
        }))];
        this.db.run('UPDATE bindings SET provider_ids=?,mode=? WHERE id=?', [JSON.stringify(providerIds), 'aggregate', String(row.id)]);
      }
      this.db.run('COMMIT');
    } catch (error) { this.db.run('ROLLBACK'); throw error; }
  }

  private one(sql: string, params: (string | number)[] = []): Record<string, unknown> | undefined { return this.rows(sql, params)[0]; }
  private rows(sql: string, params: (string | number)[] = []): Record<string, unknown>[] {
    if (this.closed) throw new Error('存储已关闭。');
    const statement = this.db.prepare(sql);
    try { statement.bind(params); const rows: Record<string, unknown>[] = []; while (statement.step()) rows.push(statement.getAsObject()); return rows; } finally { statement.free(); }
  }
  private persist(): void {
    const filename = join(this.dataDir, 'modeldock.sqlite');
    const temp = `${filename}.${randomUUID()}.tmp`;
    // sql.js export closes/reopens the connection, which resets PRAGMA state.
    const bytes = this.db.export();
    this.db.run('PRAGMA foreign_keys=ON');
    let descriptor: number | undefined, failed = false;
    try {
      descriptor = openSync(temp, 'wx', 0o600);
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
      closeSync(descriptor); descriptor = undefined;
      retryPrivateFileOperation(() => renameSync(temp, filename));
    } catch (error) { failed = true; throw error; }
    finally {
      let cleanupError: unknown; let cleanupFailed = false;
      try { if (descriptor !== undefined) closeSync(descriptor); }
      catch (error) { cleanupError = error; cleanupFailed = true; }
      try { if (existsSync(temp)) unlinkSync(temp); }
      catch (error) { if (!cleanupFailed) cleanupError = error; cleanupFailed = true; }
      if (!failed && cleanupFailed) throw cleanupError;
    }
  }
  private mutate<T>(action: () => T): T {
    if (this.closed) throw new Error('存储已关闭。');
    const before = this.db.export();
    this.db.run('PRAGMA foreign_keys=ON');
    this.db.run('BEGIN');
    try { const result = action(); this.db.run('COMMIT'); this.persist(); return result; }
    catch (error) {
      // sql.js COMMIT changes memory only. A failed private-file replacement
      // must restore that memory as well as leave the previous disk untouched.
      try { this.db.run('ROLLBACK'); } catch { /* COMMIT may already have succeeded. */ }
      let restored: Database | undefined;
      try {
        restored = new this.SQL.Database(before); restored.run('PRAGMA foreign_keys=ON');
        const failed = this.db; this.db = restored; restored = undefined;
        try { failed.close(); } catch { /* The restored database is already authoritative. */ }
      } catch {
        try { restored?.close(); } catch { /* Preserve the original mutation failure. */ }
        // If even reconstruction fails, prevent a later close/write from
        // persisting the failed in-memory mutation over the last good file.
        this.closed = true;
        try { this.db.close(); } catch { /* The previous disk file remains authoritative. */ }
      }
      throw error;
    }
  }
  private migrateByok(): void {
    const migration = 'byok-0.5.0';
    if (this.one('SELECT key FROM settings WHERE key=?', [migration])) return;
    const providers = this.listProviders();
    const models = this.listModels();
    const rows = this.rows('SELECT * FROM bindings').filter(row => Object.hasOwn(TOOL_NAMES, String(row.id)));
    const repairs = models.filter(model => {
      const provider = providers.find(source => source.id === model.providerId);
      return provider?.presetId === 'openai' && provider.baseUrl.replace(/\/+$/, '') === 'https://api.openai.com/v1'
        && model.upstreamId === 'gpt-6.3-astra' && model.wireApi === 'responses' && !model.contextWindow
        && !model.tools && !model.vision && !model.reasoningEfforts?.length && !model.defaultReasoningEffort
        && MODEL_SPEC_FIELDS.every(key => model[key] === undefined);
    });
    // Archive the previous selections and unknown specs in the same durable
    // write. Retired rows and their encrypted secret material stay untouched.
    this.db.run('INSERT INTO settings(key,value) VALUES(?,?)', [migration, this.codec.encrypt(JSON.stringify({ rows, repairs }))]);
    for (const model of repairs) {
      const spec = lookupModelMetadata(model.upstreamId, providers.find(item => item.id === model.providerId), model.wireApi);
      if (spec) this.putModel({ ...model, contextWindow: spec.contextWindow, maxInputTokens: spec.maxInputTokens,
        maxOutputTokens: spec.maxOutputTokens, tools: spec.tools ?? model.tools, vision: spec.vision, thinking: spec.thinking,
        reasoningEffortFormat: model.wireApi, reasoningEfforts: spec.reasoningEfforts, defaultReasoningEffort: spec.defaultReasoningEffort });
    }
    // Require a new opt-in before a sync can remove a third-party registration.
    this.db.run("UPDATE bindings SET vscode_sync_scope='managed' WHERE id='vscode'");
    this.db.run("UPDATE bindings SET copilot_sync_scope='managed' WHERE id='copilot'");
    for (const row of rows) {
      const tool = row.id as ToolId;
      const previous = JSON.parse(String(row.provider_ids ?? '[]')) as string[];
      let ids = previous.filter(id => providers.some(provider => provider.id === id));
      const previousModels = JSON.parse(String(row.model_ids)) as string[];
      let exact = row.model_selection === 'selected' || !row.model_selection && previousModels.length > 0;
      let preferred = String(row.default_model_id);
      let enabled = Boolean(row.enabled);
      if (!supportsMultipleSources(tool) && (row.mode === 'aggregate' || ids.length > 1)) {
        // Do not choose a single provider or expose its key on behalf of the user.
        const draft = row.connection_choices && JSON.parse(String(row.connection_choices)).direct;
        if (draft && providers.some(provider => provider.id === draft.providerId)) {
          ids = [draft.providerId]; preferred = draft.defaultModelId ?? ''; exact = false;
        } else if (ids.length > 1) { ids = []; preferred = ''; }
        enabled = false;
      }
      const modelIds = previousModels.filter(id => models.some(model => model.id === id && ids.includes(model.providerId)));
      const selection = exact ? 'selected' : row.model_selection === 'all' ? 'all' : undefined;
      const available = resolveBindingModels({ id: tool, name: TOOL_NAMES[tool], note: '', enabled: true, mode: 'direct',
        providerIds: ids, modelIds, modelSelection: selection, defaultModelId: preferred }, models, providers);
      if (!available.some(model => model.id === preferred)) preferred = '';
      this.db.run("UPDATE bindings SET mode='direct',enabled=?,provider_ids=?,model_ids=?,model_selection=?,default_model_id=? WHERE id=?",
        [Number(enabled && !!available.length), JSON.stringify(ids), JSON.stringify(modelIds), selection ?? null, preferred, tool]);
    }
  }

  private provider(row: Record<string, unknown>): Provider {
    return { id: String(row.id), name: String(row.name), kind: 'openai-compatible', presetId: row.preset_id as Provider['presetId'],
      baseUrl: String(row.base_url), enabled: Boolean(row.enabled), hasSecret: Boolean(this.one('SELECT provider_id FROM secrets WHERE provider_id=?', [String(row.id)])),
      authStatus: row.auth_status as Provider['authStatus'], note: String(row.note), messagesAuth: row.messages_auth === 'api-key' ? 'api-key' : 'bearer',
      ...(row.claude_base_url ? { claudeBaseUrl: String(row.claude_base_url) } : {}) };
  }
  listProviders(): Provider[] { return this.rows('SELECT * FROM providers WHERE ' + apiSource + ' ORDER BY rowid').map(row => this.provider(row)); }
  getProvider(providerId: string): Provider | undefined {
    const row = this.one('SELECT * FROM providers WHERE id=? AND ' + apiSource, [providerId]);
    return row ? this.provider(row) : undefined;
  }
  getManagedState<T>(key: string, fallback: T): T {
    const name = this.managedKey(key);
    const row = this.one('SELECT value FROM settings WHERE key=?', [name]);
    if (!row) return structuredClone(fallback);
    try { return JSON.parse(this.codec.decrypt(String(row.value))) as T; }
    catch { throw new Error('管理配置无法读取，请检查本地数据库和加密环境。'); }
  }
  setManagedState(key: string, value: unknown): void {
    const name = this.managedKey(key);
    const encoded = JSON.stringify(value);
    if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 8 * 1024 * 1024) throw new Error('管理配置过大或无效。');
    this.mutate(() => this.db.run('INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value', [name, this.codec.encrypt(encoded)]));
  }
  /** Back up only a managed payload through the same main-process secret codec. */
  createManagedBackup(kind: string, value: unknown): string {
    if (this.closed) throw new Error('存储已关闭。');
    if (typeof kind !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(kind)) throw new Error('管理备份类型无效。');
    try {
      const encoded = JSON.stringify(value);
      if (typeof encoded !== 'string' || Buffer.byteLength(encoded, 'utf8') > 8 * 1024 * 1024) throw new Error('Invalid backup');
      const encrypted = this.codec.encrypt(encoded);
      if (typeof encrypted !== 'string' || !encrypted || Buffer.byteLength(encrypted, 'utf8') > 16 * 1024 * 1024) throw new Error('Invalid ciphertext');
      const folder = join(this.dataDir, 'backups', `${kind}-${Date.now()}-${randomUUID()}`);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      if (process.platform === 'win32') {
        const identity = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
        const sid = identity.match(/S-1-\d+(?:-\d+)+/)?.[0];
        if (!sid) throw new Error('Identity unavailable');
        execFileSync('icacls.exe', [folder, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], { windowsHide: true, stdio: 'pipe' });
      } else chmodSync(folder, 0o700);
      const file = join(folder, 'managed-state.enc');
      writeFileSync(file, encrypted, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(file, 0o600);
      return file;
    } catch { throw new Error('无法创建加密管理备份，尚未修改外部应用。'); }
  }
  private managedKey(key: string): string {
    if (typeof key !== 'string' || !/^[a-zA-Z0-9_.:-]{1,120}$/.test(key)) throw new Error('管理配置名称无效。');
    return `managed:${key}`;
  }
  saveProvider(input: ProviderInput, beforeCommit?: (provider: Provider) => void): Provider {
    let providerId = input.id ? id(input.id) : randomUUID();
    const name = text(input.name, '供应商名称', 120);
    if (input.kind !== 'openai-compatible' || typeof input.enabled !== 'boolean') throw new Error('供应商类型或启用状态无效。');
    if (input.messagesAuth !== undefined && (!['api-key', 'bearer'].includes(input.messagesAuth) || input.kind !== 'openai-compatible')) throw new Error('Messages 鉴权方式无效。');
    let existing = this.getProvider(providerId);
    if (input.id && !existing) throw new Error('供应商不存在，请刷新后重试。');
    const preset = presetById(input.presetId ?? existing?.presetId ?? 'custom');
    if (!preset) throw new Error('供应商预设不存在。');
    if (preset.kind !== input.kind) throw new Error('供应商类型与预设不一致。');
    if (typeof input.baseUrl !== 'string') throw new Error('上游地址无效。');
    const baseUrl = input.baseUrl.trim() ? validateUpstreamUrl(input.baseUrl) : '';
    const note = typeof input.note === 'string' ? input.note.slice(0, 1000) : '';
    const apiKey = input.apiKey === undefined ? undefined : normalizeApiKey(input.apiKey);
    if (input.claudeBaseUrl !== undefined && (typeof input.claudeBaseUrl !== 'string' || input.kind !== 'openai-compatible')) throw new Error('Claude Code 接口地址无效。');
    const claudeBaseUrl = input.claudeBaseUrl === undefined ? existing?.claudeBaseUrl ?? '' : input.claudeBaseUrl.trim() ? validateUpstreamUrl(input.claudeBaseUrl) : '';
    if (existing?.hasSecret && !apiKey && (existing.baseUrl !== baseUrl || (existing.claudeBaseUrl ?? '') !== claudeBaseUrl)) {
      throw new Error('接口地址已更改，请重新填写 API Key。');
    }
    if (/\/v1\/messages\/?$/.test(claudeBaseUrl)) throw new Error('Claude Code 接口请填写基址，不包含 /v1/messages。');
    if (input.kind === 'openai-compatible') {
      const identity = providerIdentity({ kind: input.kind, name, baseUrl });
      const matches = this.listProviders().filter(provider => provider.kind === 'openai-compatible' && providerIdentity(provider) === identity && provider.id !== providerId);
      const duplicateMessage = '已存在同名同地址供应商，请编辑它；不同账号使用不同名称。';
      if (existing) {
        // Old duplicate groups remain editable, but an edit cannot create a new collision.
        if (matches.length && providerIdentity(existing) !== identity) throw new Error(duplicateMessage);
      } else if (matches.length) {
        if (input.id) throw new Error(duplicateMessage);
        const ranked = this.rankDuplicateProviders(matches);
        if (!apiKey) return ranked[0];
        const configured = ranked.filter(provider => provider.hasSecret || this.providerModelCount(provider.id) > 0);
        if (configured.length) {
          try {
            if (configured.every(provider => this.readDuplicateApiKey(provider.id) === apiKey)) return configured[0];
          } catch { /* A duplicate must never replace unreadable credentials. */ }
          throw new Error(duplicateMessage);
        }
        // Configure the existing empty preset rather than append another copy.
        existing = ranked[0];
        providerId = existing.id;
      }
    }
    return this.mutate(() => {
      this.db.run('INSERT INTO providers(id,name,kind,base_url,enabled,auth_status,note,preset_id,messages_auth,claude_base_url) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,kind=excluded.kind,base_url=excluded.base_url,enabled=excluded.enabled,note=excluded.note,preset_id=excluded.preset_id,messages_auth=excluded.messages_auth,claude_base_url=excluded.claude_base_url', [providerId, name, input.kind, baseUrl, Number(input.enabled), existing?.authStatus ?? 'missing', note, preset.id, input.messagesAuth ?? existing?.messagesAuth ?? (preset.id === 'anthropic' ? 'api-key' : 'bearer'), claudeBaseUrl]);
      if (apiKey) {
        this.putSecret(providerId, { apiKey });
      }
      const saved = this.getProvider(providerId)!;
      beforeCommit?.(saved);
      return saved;
    });
  }
  private providerModelCount(providerId: string): number { return Number(this.one('SELECT COUNT(*) AS count FROM models WHERE provider_id=?', [providerId])?.count ?? 0); }
  private rankDuplicateProviders(providers: Provider[]): Provider[] {
    const keyScore = (provider: Provider) => { try { return this.readDuplicateApiKey(provider.id) ? 2 : 0; } catch { return 1; } };
    return [...providers].sort((a, b) => keyScore(b) - keyScore(a) || this.providerModelCount(b.id) - this.providerModelCount(a.id) || a.id.localeCompare(b.id));
  }
  private readDuplicateApiKey(providerId: string): string {
    const row = this.one("SELECT ciphertext FROM secrets JOIN providers ON providers.id=secrets.provider_id WHERE provider_id=? AND " + apiSource, [providerId]);
    if (!row) return '';
    let decoded: unknown;
    try { decoded = JSON.parse(this.codec.decrypt(String(row.ciphertext))); }
    catch { throw new Error('存在无法读取的凭据，请先在供应商编辑页修复后再合并。'); }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded) || Object.keys(decoded).some(key => key !== 'apiKey')) throw new Error('存在异常凭据结构，无法安全合并，请先检查对应供应商。');
    const apiKey = (decoded as Record<string, unknown>).apiKey;
    if (apiKey === undefined) return '';
    if (typeof apiKey !== 'string') throw new Error('存在异常凭据结构，无法安全合并，请先检查对应供应商。');
    try { return normalizeApiKey(apiKey); }
    catch { throw new Error('存在无效 API Key，无法安全合并，请先编辑对应供应商。'); }
  }
  private duplicateFingerprint(providerIds: string[]): string {
    const group = new Set(providerIds);
    // Fingerprint ciphertext, never plaintext keys; edits to models or filters invalidate preview.
    const state = {
      providers: this.rows('SELECT * FROM providers ORDER BY id'),
      secrets: this.rows('SELECT * FROM secrets ORDER BY provider_id').filter(row => group.has(String(row.provider_id))),
      models: this.rows('SELECT * FROM models ORDER BY id'),
      bindings: this.rows('SELECT * FROM bindings ORDER BY id'),
    };
    return createHash('sha256').update(JSON.stringify(state)).digest('hex');
  }
  private mergedProviderNote(providers: Provider[]): string {
    const note = [...new Set(providers.map(provider => provider.note.trim()).filter(Boolean))].join('\n\n');
    if (note.length > 1000) throw new Error('合并后的备注超过 1000 字，请先整理备注后再合并。');
    return note;
  }
  private mergedBindings(providerIds: string[], targetProviderId: string): ToolBinding[] {
    const group = new Set(providerIds), models = this.listModels();
    const updatedModels = models.map(model => group.has(model.providerId) ? { ...model, providerId: targetProviderId } : model);
    return this.allBindings().map(binding => {
      if (!(binding.providerIds ?? []).some(providerId => group.has(providerId))) return binding;
      const selectedProviderIds = [...new Set((binding.providerIds ?? []).map(providerId => group.has(providerId) ? targetProviderId : providerId))];
      const selectedModels = resolveBindingModels({ ...binding, enabled: true }, models.map(model => ({ ...model, enabled: true })));
      const allAfter = resolveBindingModels({ ...binding, enabled: true, providerIds: selectedProviderIds }, updatedModels.map(model => ({ ...model, enabled: true })));
      const selectedIds = new Set(selectedModels.map(model => model.id));
      const expandsSelection = allAfter.some(model => !selectedIds.has(model.id));
      // Freeze implicit "all source models" when only part of the duplicate group was selected.
      // Empty filters mean all, so a previously empty selection must remain disabled.
      const freezeSelection = expandsSelection && (binding.modelSelection === 'all' || binding.modelSelection === undefined && !binding.modelIds.length);
      const modelIds = freezeSelection ? selectedModels.map(model => model.id) : binding.modelIds;
      const modelSelection = freezeSelection ? 'selected' as const : binding.modelSelection;
      return { ...binding, providerIds: selectedProviderIds, modelIds, modelSelection, enabled: binding.enabled && !(expandsSelection && modelIds.length === 0) };
    });
  }
  listProviderDuplicates(): ProviderDuplicateGroup[] {
    const grouped = new Map<string, Provider[]>();
    for (const provider of this.listProviders()) {
      if (provider.kind !== 'openai-compatible') continue;
      const identity = providerIdentity(provider);
      grouped.set(identity, [...(grouped.get(identity) ?? []), provider]);
    }
    const models = this.listModels(), bindings = this.allBindings(), providers = this.listProviders();
    return [...grouped.values()].filter(group => group.length > 1).map(group => {
      const ranked = this.rankDuplicateProviders(group), target = ranked[0];
      const providerIds = group.map(provider => provider.id).sort();
      let canMerge = true, message = '合并保留全部模型和别名；工具可用模型范围保持不变。';
      try {
        const keys = [...new Set(group.map(provider => this.readDuplicateApiKey(provider.id)).filter(Boolean))];
        if (keys.length > 1) throw new Error('这些供应商使用不同 API Key，请保留为不同账号并使用不同名称。');
        if (new Set(group.map(provider => provider.enabled)).size > 1) throw new Error('这些供应商的启用状态不同，请先统一启用状态后再合并。');
        if (new Set(group.map(provider => provider.presetId ?? 'custom')).size > 1) throw new Error('这些供应商的预设不同，请先统一预设后再合并。');
        if (new Set(group.map(provider => provider.messagesAuth ?? 'bearer')).size > 1) throw new Error('这些供应商的 Messages 鉴权方式不同，请先统一后再合并。');
        if (new Set(group.map(provider => provider.claudeBaseUrl ?? '')).size > 1) throw new Error('这些供应商的 Claude Code 接口不同，请先统一后再合并。');
        this.mergedProviderNote(ranked);
      } catch (error) { canMerge = false; message = error instanceof Error ? error.message : '当前重复供应商无法安全合并。'; }
      const proposed = this.mergedBindings(providerIds, target.id);
      const updatedModels = models.map(model => providerIds.includes(model.providerId) ? { ...model, providerId: target.id } : model);
      const affectedTools = bindings.flatMap((binding, index) => (binding.providerIds ?? []).some(providerId => providerIds.includes(providerId)) ? [{ id: binding.id, name: binding.name, beforeModels: resolveBindingModels(binding, models, providers).length, afterModels: resolveBindingModels(proposed[index], updatedModels, providers).length }] : []);
      return { name: target.name, baseUrl: target.baseUrl, providerIds, targetProviderId: target.id, totalModels: group.reduce((count, provider) => count + this.providerModelCount(provider.id), 0), providers: group.map(provider => ({ id: provider.id, name: provider.name, hasSecret: provider.hasSecret, modelCount: this.providerModelCount(provider.id), enabled: provider.enabled })), canMerge, message, fingerprint: this.duplicateFingerprint(providerIds), affectedTools };
    });
  }
  private backupForProviderMerge(): string {
    const backupDir = join(this.dataDir, 'backups', `provider-merge-${Date.now()}-${randomUUID()}`);
    mkdirSync(backupDir, { recursive: true, mode: 0o700 });
    try {
      if (process.platform === 'win32') {
        const identity = execFileSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true });
        const sid = identity.match(/S-1-\d+(?:-\d+)+/)?.[0];
        if (!sid) throw new Error('Windows 用户身份不可用。');
        execFileSync('icacls.exe', [backupDir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], { windowsHide: true, stdio: 'pipe' });
      } else chmodSync(backupDir, 0o700);
      const path = join(backupDir, 'modeldock.sqlite');
      const bytes = this.db.export(); this.db.run('PRAGMA foreign_keys=ON');
      writeFileSync(path, bytes, { flag: 'wx', mode: 0o600 });
      if (process.platform !== 'win32') chmodSync(path, 0o600);
      return path;
    } catch { throw new Error('无法创建受限权限的数据库备份，合并已取消。'); }
  }
  mergeProviderDuplicates(providerIds: string[], fingerprint: string): ProviderMergeResult {
    if (!Array.isArray(providerIds) || providerIds.length < 2 || providerIds.some(providerId => typeof providerId !== 'string') || new Set(providerIds).size !== providerIds.length || typeof fingerprint !== 'string') throw new Error('重复供应商合并参数无效。');
    const requested = [...providerIds].sort();
    const group = this.listProviderDuplicates().find(candidate => candidate.providerIds.length === requested.length && candidate.providerIds.every((providerId, index) => providerId === requested[index]));
    if (!group || group.fingerprint !== fingerprint) throw new Error('供应商或模型配置已变化，请重新检查重复项后再合并。');
    if (!group.canMerge) throw new Error(group.message);
    const keptProviderId = group.targetProviderId, removedProviderIds = requested.filter(providerId => providerId !== keptProviderId);
    const members = this.rankDuplicateProviders(requested.map(providerId => this.getProvider(providerId)!));
    const note = this.mergedProviderNote(members), bindings = this.mergedBindings(requested, keptProviderId);
    const movedModels = removedProviderIds.reduce((count, providerId) => count + this.providerModelCount(providerId), 0);
    const keySource = members.find(provider => this.readDuplicateApiKey(provider.id));
    const sourceSecret = keySource ? this.one('SELECT ciphertext FROM secrets WHERE provider_id=?', [keySource.id]) : undefined;
    const backupPath = this.backupForProviderMerge();
    return this.mutate(() => {
      // Preserve the existing encrypted credential bytes rather than decrypt/re-encrypt.
      if (sourceSecret) this.db.run('INSERT INTO secrets(provider_id,ciphertext) VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET ciphertext=excluded.ciphertext', [keptProviderId, String(sourceSecret.ciphertext)]);
      else this.db.run('DELETE FROM secrets WHERE provider_id=?', [keptProviderId]);
      this.db.run('UPDATE providers SET note=?,auth_status=? WHERE id=?', [note, sourceSecret ? 'ready' : 'missing', keptProviderId]);
      for (const providerId of removedProviderIds) {
        this.db.run('UPDATE models SET provider_id=? WHERE provider_id=?', [keptProviderId, providerId]);
      }
      for (const binding of bindings) this.db.run('UPDATE bindings SET enabled=?,provider_ids=?,model_ids=?,model_selection=?,default_model_id=? WHERE id=?', [Number(binding.enabled), binding.providerIds === undefined ? null : JSON.stringify(binding.providerIds), JSON.stringify(binding.modelIds), binding.modelSelection ?? null, binding.defaultModelId, binding.id]);
      for (const providerId of removedProviderIds) {
        this.db.run('DELETE FROM secrets WHERE provider_id=?', [providerId]);
        this.db.run('DELETE FROM providers WHERE id=?', [providerId]);
      }
      return { keptProviderId, removedProviderIds, movedModels, backupPath };
    });
  }
  deleteProvider(providerId: string): void { this.mutate(() => {
    if (!this.getProvider(providerId)) throw new Error('供应商不存在。');
    // Explicit cleanup also repairs databases created by an older connection
    // with foreign key enforcement disabled.
    this.db.run('DELETE FROM models WHERE provider_id=?', [providerId]);
    this.db.run('DELETE FROM secrets WHERE provider_id=?', [providerId]);
    this.db.run('DELETE FROM providers WHERE id=?', [providerId]);
    this.pruneBindings();
  }); }
  /** The synchronous DB phase ends before the caller awaits external tool sync. */
  beginProviderRemoval(providerId: string): ProviderRemovalCheckpoint {
    if (!this.getProvider(providerId)) throw new Error('供应商不存在。');
    const provider = this.one('SELECT rowid AS __removal_rowid,* FROM providers WHERE id=?', [providerId]);
    if (!provider) throw new Error('供应商不存在。');
    const secret = this.one('SELECT * FROM secrets WHERE provider_id=?', [providerId]);
    const models = this.rows('SELECT rowid AS __removal_rowid,* FROM models WHERE provider_id=? ORDER BY rowid', [providerId]);
    const bindingsBefore = this.rows('SELECT * FROM bindings ORDER BY id');
    const visibleBindings = this.listBindings();
    const authKeys = ['auth-metadata:', 'auth-usage:'].map(prefix => this.managedKey(prefix + providerId));
    const authRows = this.rows('SELECT * FROM settings WHERE key IN(?,?) ORDER BY key', authKeys);
    const backupPath = this.createManagedBackup('provider-remove', { version: 1, dataDir: this.dataDir, provider, secret, models, authRows, bindings: bindingsBefore });
    let bindingsAfter: Record<string, unknown>[];
    try {
      bindingsAfter = this.mutate(() => {
        this.db.run('DELETE FROM models WHERE provider_id=?', [providerId]);
        this.db.run('DELETE FROM secrets WHERE provider_id=?', [providerId]);
        this.db.run('DELETE FROM providers WHERE id=?', [providerId]);
        this.db.run('DELETE FROM settings WHERE key IN(?,?)', authKeys);
        this.pruneBindings();
        return this.rows('SELECT * FROM bindings ORDER BY id');
      });
    } catch {
      // A persistence failure can occur after COMMIT. With no asynchronous
      // work in this phase, restoring these exact rows cannot race user edits.
      if (!this.one('SELECT id FROM providers WHERE id=?', [providerId])) try {
        this.mutate(() => { this.insertRemovalRows('providers', [provider]); if (secret) this.insertRemovalRows('secrets', [secret]); this.insertRemovalRows('models', models); this.insertRemovalRows('settings', authRows); this.insertRemovalRows('bindings', bindingsBefore); });
      } catch { throw new Error('供应商删除未完成，自动恢复失败；已保留加密备份。'); }
      throw new Error('供应商删除未完成，尚未同步外部工具；已保留加密备份。');
    }
    const changedIds = new Set(bindingsBefore.filter(before => JSON.stringify(before) !== JSON.stringify(bindingsAfter.find(after => after.id === before.id))).map(row => String(row.id)));
    const affectedToolIds = Object.keys(TOOL_NAMES).filter(tool => changedIds.has(tool)) as ToolId[];
    const checkpoint: ProviderRemovalCheckpoint = { id: randomUUID(), providerId, backupPath, affectedToolIds, beforeBindings: visibleBindings.filter(binding => affectedToolIds.includes(binding.id)), afterBindings: this.listBindings().filter(binding => affectedToolIds.includes(binding.id)) };
    this.providerRemovals.set(checkpoint.id, { checkpoint: structuredClone(checkpoint), provider, secret, models, authKeys, authRows, bindingsBefore: bindingsBefore.filter(row => changedIds.has(String(row.id))), bindingsAfter: bindingsAfter.filter(row => changedIds.has(String(row.id))) });
    return structuredClone(checkpoint);
  }
  /** Restore only this removal, preserving request logs and unrelated edits. */
  restoreProviderRemoval(checkpoint: ProviderRemovalCheckpoint): void {
    const saved = this.providerRemoval(checkpoint);
    if (this.one('SELECT id FROM providers WHERE id=?', [checkpoint.providerId]) || this.one('SELECT id FROM models WHERE provider_id=?', [checkpoint.providerId]) || this.one('SELECT provider_id FROM secrets WHERE provider_id=?', [checkpoint.providerId]) || this.rows('SELECT * FROM settings WHERE key IN(?,?)', saved.authKeys).length) throw new Error('删除后的供应商数据已变化，未覆盖新内容；请使用保留的加密备份恢复。');
    for (const expected of saved.bindingsAfter) if (JSON.stringify(this.one('SELECT * FROM bindings WHERE id=?', [String(expected.id)])) !== JSON.stringify(expected)) throw new Error('受影响工具的选择已变化，未覆盖新选择；请使用保留的加密备份恢复。');
    if (this.one('SELECT id FROM providers WHERE rowid=?', [Number(saved.provider.__removal_rowid)])) throw new Error('供应商排序位置已被新来源使用，未覆盖新来源；请使用保留的加密备份恢复。');
    for (const model of saved.models) if (this.one('SELECT id FROM models WHERE id=? OR alias=? OR rowid=?', [String(model.id), String(model.alias), Number(model.__removal_rowid)])) throw new Error('模型 ID、接口别名或排序位置已被其他来源使用，未覆盖该模型；请使用保留的加密备份恢复。');
    try {
      this.mutate(() => {
        this.insertRemovalRows('providers', [saved.provider]);
        if (saved.secret) this.insertRemovalRows('secrets', [saved.secret]);
        this.insertRemovalRows('models', saved.models);
        this.insertRemovalRows('settings', saved.authRows);
        this.insertRemovalRows('bindings', saved.bindingsBefore);
      });
    } catch { throw new Error('无法恢复供应商数据，已保留加密备份。'); }
    this.providerRemovals.delete(checkpoint.id);
  }
  /** Release the in-memory handle after every affected tool has synchronized. */
  finishProviderRemoval(checkpoint: ProviderRemovalCheckpoint): void { this.providerRemoval(checkpoint); this.providerRemovals.delete(checkpoint.id); }
  private providerRemoval(checkpoint: ProviderRemovalCheckpoint): ProviderRemovalData {
    const saved = checkpoint && this.providerRemovals.get(checkpoint.id);
    if (!saved || checkpoint.providerId !== saved.checkpoint.providerId || checkpoint.backupPath !== saved.checkpoint.backupPath) throw new Error('供应商删除恢复记录无效或已结束。');
    return saved;
  }
  private insertRemovalRows(table: 'providers' | 'secrets' | 'models' | 'settings' | 'bindings', rows: Record<string, unknown>[]): void {
    const validColumns = new Set(this.rows(`PRAGMA table_info(${table})`).map(row => String(row.name)));
    for (const row of rows) {
      const columns = Object.keys(row);
      if (!columns.length || columns.some(column => !validColumns.has(column) && !(column === '__removal_rowid' && (table === 'providers' || table === 'models')))) throw new Error('恢复记录格式无效。');
      this.db.run(`INSERT OR REPLACE INTO ${table}(${columns.map(column => column === '__removal_rowid' ? 'rowid' : column).join(',')}) VALUES(${columns.map(() => '?').join(',')})`, columns.map(column => row[column]) as (string | number | null)[]);
    }
  }
  getSecret(providerId: string): ProviderSecret | undefined {
    const row = this.one("SELECT ciphertext FROM secrets JOIN providers ON providers.id=secrets.provider_id WHERE provider_id=? AND " + apiSource, [providerId]);
    if (!row) return undefined;
    const secret = JSON.parse(this.codec.decrypt(String(row.ciphertext))) as ProviderSecret;
    return secret.apiKey ? { apiKey: normalizeApiKey(secret.apiKey) } : undefined;
  }
  private putSecret(providerId: string, secret: ProviderSecret): void {
    if (!this.getProvider(providerId)) throw new Error('供应商不存在。');
    if (Object.keys(secret).some(key => key !== 'apiKey')) throw new Error('仅支持 API Key。');
    const filtered = { apiKey: secret.apiKey && normalizeApiKey(secret.apiKey) };
    const ready = Boolean(filtered.apiKey);
    if (ready) this.db.run('INSERT INTO secrets(provider_id,ciphertext) VALUES(?,?) ON CONFLICT(provider_id) DO UPDATE SET ciphertext=excluded.ciphertext', [providerId, this.codec.encrypt(JSON.stringify(filtered))]);
    else this.db.run('DELETE FROM secrets WHERE provider_id=?', [providerId]);
    this.db.run('UPDATE providers SET auth_status=? WHERE id=?', [ready ? 'ready' : 'missing', providerId]);
  }
  setSecret(providerId: string, secret: ProviderSecret): void { this.mutate(() => this.putSecret(providerId, secret)); }
  private model(row: Record<string, unknown>): Model {
    const reasoningEfforts = sanitizeReasoningEfforts(JSON.parse(String(row.reasoning_efforts ?? '[]')));
    const defaultLevel = row.default_reasoning_effort;
    let specs = {};
    try { specs = modelSpecs(JSON.parse(String(row.specs_json ?? '{}'))); } catch { /* Malformed optional metadata cannot replace the model's existing fields. */ }
    return { id: String(row.id), providerId: String(row.provider_id), upstreamId: String(row.upstream_id), alias: String(row.alias), displayName: String(row.display_name), wireApi: row.wire_api as Model['wireApi'], contextWindow: Number(row.context_window), tools: Boolean(row.tools), vision: Boolean(row.vision), enabled: Boolean(row.enabled), reasoningEfforts, ...(isReasoningEffort(defaultLevel) && reasoningEfforts.includes(defaultLevel) ? { defaultReasoningEffort: defaultLevel } : {}), ...specs };
  }
  listModels(): Model[] { return this.rows("SELECT models.* FROM models JOIN providers ON providers.id=models.provider_id WHERE " + apiSource + " ORDER BY models.rowid").map(row => this.model(row)); }
  saveModel(input: ModelInput): Model { return this.saveModels([input])[0]; }
  saveModels(inputs: ModelInput[]): Model[] {
    if (!Array.isArray(inputs) || !inputs.length || inputs.length > 2000) throw new Error('模型批量数量无效。');
    return this.mutate(() => {
      const models = inputs.map(input => this.putModel(input));
      this.pruneBindings();
      return models;
    });
  }
  private putModel(input: ModelInput): Model {
    const modelId = input.id ? id(input.id) : randomUUID();
    if (input.id) this.assertModelNotRetired(modelId);
    const provider = this.getProvider(input.providerId);
    if (!provider) throw new Error('模型引用的供应商不存在。');
    const requestedAlias = text(input.alias, '模型别名', 400);
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(requestedAlias)) throw new Error('模型别名只能包含字母、数字和 . _ : / -。');
    // Archived rows still reserve their database aliases. Include them only
    // for collision avoidance, never in the published model catalog.
    const alias = suggestModelAlias(input.providerId, requestedAlias, this.rows('SELECT id,provider_id,alias FROM models').map(row => ({ id: String(row.id), providerId: String(row.provider_id), alias: String(row.alias) })), modelId);
    if (alias.length > 400) throw new Error('模型别名过长。');
    if (!['chat-completions', 'responses', 'messages'].includes(input.wireApi)) throw new Error('模型协议无效。');
    if (input.wireApi === 'messages' && this.getProvider(input.providerId)?.kind !== 'openai-compatible') throw new Error('Messages 协议仅支持 API 供应商。');
    if (!Number.isSafeInteger(input.contextWindow) || input.contextWindow < 0 || [input.tools, input.vision, input.enabled].some(v => typeof v !== 'boolean')) throw new Error('模型能力参数无效。');
    const reasoningEfforts = input.reasoningEfforts ?? [];
    if (!Array.isArray(reasoningEfforts) || reasoningEfforts.length > 7 || new Set(reasoningEfforts).size !== reasoningEfforts.length || reasoningEfforts.some(level => !isReasoningEffort(level))) throw new Error('思考强度级别无效。');
    const defaultReasoningEffort = input.defaultReasoningEffort;
    if (defaultReasoningEffort !== undefined && (!isReasoningEffort(defaultReasoningEffort) || !reasoningEfforts.includes(defaultReasoningEffort))) throw new Error('默认思考强度必须属于模型支持的级别。');
    const specs = modelSpecs(input, true);
    const baseModel = { ...input };
    for (const key of MODEL_SPEC_FIELDS) delete baseModel[key];
    const model: Model = { ...baseModel, ...specs, id: modelId, upstreamId: text(input.upstreamId, '上游模型 ID'), alias, displayName: text(input.displayName, '模型显示名称'), reasoningEfforts, ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}) };
    this.db.run('INSERT INTO models(id,provider_id,upstream_id,alias,display_name,wire_api,context_window,tools,vision,enabled,reasoning_efforts,default_reasoning_effort,specs_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET provider_id=excluded.provider_id,upstream_id=excluded.upstream_id,alias=excluded.alias,display_name=excluded.display_name,wire_api=excluded.wire_api,context_window=excluded.context_window,tools=excluded.tools,vision=excluded.vision,enabled=excluded.enabled,reasoning_efforts=excluded.reasoning_efforts,default_reasoning_effort=excluded.default_reasoning_effort,specs_json=excluded.specs_json', [modelId, model.providerId, model.upstreamId, alias, model.displayName, model.wireApi, model.contextWindow, Number(model.tools), Number(model.vision), Number(model.enabled), JSON.stringify(reasoningEfforts), defaultReasoningEffort ?? null, JSON.stringify(specs)]); return model;
  }
  private assertModelNotRetired(modelId: string): void {
    if (this.one('SELECT models.id FROM models JOIN providers ON providers.id=models.provider_id WHERE models.id=? AND NOT (' + apiSource + ')', [modelId])) throw new Error('模型来源已停用，原始数据仅保留存档。');
  }
  deleteModel(modelId: string): void { this.assertModelNotRetired(modelId); this.mutate(() => { this.db.run('DELETE FROM models WHERE id=?', [modelId]); this.pruneBindings(); }); }
  private allBindings(): ToolBinding[] {
    return this.rows('SELECT * FROM bindings ORDER BY rowid').filter(row => Object.hasOwn(TOOL_NAMES, String(row.id))).map(row => ({
      id: row.id as ToolId, name: TOOL_NAMES[row.id as ToolId], enabled: Boolean(row.enabled), mode: 'direct',
      providerIds: row.provider_ids === null ? undefined : JSON.parse(String(row.provider_ids)),
      modelIds: JSON.parse(String(row.model_ids)), defaultModelId: String(row.default_model_id), note: String(row.note),
      ...(row.model_selection === 'selected' || row.model_selection === 'all' ? { modelSelection: row.model_selection } : {}),
      ...(row.id === 'vscode' ? { vscodeSyncScope: row.vscode_sync_scope === 'selected' ? 'selected' as const : 'managed' as const } : {}),
      ...(row.id === 'copilot' ? { copilotSyncScope: row.copilot_sync_scope === 'selected' ? 'selected' as const : 'managed' as const } : {}),
      ...(row.id === 'claude-code' ? { claudeDisableTelemetry: row.claude_disable_telemetry !== 0 } : {}),
    }));
  }
  listBindings(): ToolBinding[] { const bindings = this.allBindings(); return Object.keys(TOOL_NAMES).flatMap(tool => bindings.filter(binding => binding.id === tool)); }
  /** Restore a captured sync choice exactly, without replacing unrelated tool metadata. */
  restoreBindingSelection(binding: ToolBinding): void {
    if (!Object.hasOwn(TOOL_NAMES, binding.id) || !this.one('SELECT id FROM bindings WHERE id=?', [binding.id]) || typeof binding.enabled !== 'boolean' || !Array.isArray(binding.modelIds) || typeof binding.defaultModelId !== 'string') throw new Error('工具绑定无效。');
    const models = this.listModels(), providers = this.listProviders();
    const providerIds = binding.providerIds;
    if (providerIds !== undefined && (!Array.isArray(providerIds) || providerIds.some(providerId => typeof providerId !== 'string' || !providers.some(provider => provider.id === providerId)))) throw new Error('撤销引用的来源已不存在。');
    if (binding.modelIds.some(modelId => typeof modelId !== 'string' || !models.some(model => model.id === modelId)) || binding.defaultModelId && !models.some(model => model.id === binding.defaultModelId)) throw new Error('撤销引用的模型已不存在。');
    const current = this.allBindings().find(item => item.id === binding.id)!;
    this.saveBinding({ ...binding, note: current.note });
  }
  saveBinding(binding: ToolBinding): void {
    if (!Object.hasOwn(TOOL_NAMES, binding.id) || typeof binding.enabled !== 'boolean' || !Array.isArray(binding.modelIds) || typeof binding.defaultModelId !== 'string') throw new Error('工具绑定无效。');
    if (binding.modelSelection !== undefined && !['all', 'selected'].includes(binding.modelSelection)) throw new Error('模型选择方式无效。');
    const previousSelection = this.one('SELECT model_selection FROM bindings WHERE id=?', [binding.id])?.model_selection;
    const modelSelection = binding.modelSelection ?? (binding.modelIds.length ? 'selected'
      : previousSelection === 'selected' || previousSelection === 'all' ? previousSelection : undefined);
    if (binding.vscodeSyncScope !== undefined && !['managed', 'selected'].includes(binding.vscodeSyncScope)) throw new Error('VS Code 同步范围无效。');
    if (binding.id !== 'vscode' && binding.vscodeSyncScope === 'selected') throw new Error('自定义供应商同步范围仅适用于 VS Code。');
    const previousVscode = this.one('SELECT vscode_sync_scope FROM bindings WHERE id=?', [binding.id]);
    const syncScope = binding.id === 'vscode' ? binding.vscodeSyncScope ?? (previousVscode?.vscode_sync_scope === 'selected' ? 'selected' : 'managed') : 'managed';
    if (binding.copilotSyncScope !== undefined && !['managed', 'selected'].includes(binding.copilotSyncScope)) throw new Error('Copilot 同步范围无效。');
    if (binding.id !== 'copilot' && binding.copilotSyncScope === 'selected') throw new Error('自定义供应商同步范围仅适用于 Copilot。');
    const previousCopilotScope = this.one('SELECT copilot_sync_scope FROM bindings WHERE id=?', [binding.id])?.copilot_sync_scope;
    const copilotScope = binding.id === 'copilot' ? binding.copilotSyncScope ?? (previousCopilotScope === 'selected' ? 'selected' : 'managed') : 'managed';
    const allModels = this.listModels();
    const models = new Set(allModels.map(model => model.id));
    const modelIds = [...new Set(binding.modelIds)];
    if (modelIds.some(modelId => typeof modelId !== 'string' || !models.has(modelId))) throw new Error('工具绑定引用了不存在的模型。');
    const mode = binding.mode ?? 'direct';
    if (mode !== 'direct') throw new Error('仅支持 API Key 直连。');
    if (binding.providerIds !== undefined && !Array.isArray(binding.providerIds)) throw new Error('来源选择无效。');
    const providerIds = binding.providerIds === undefined ? [...new Set(allModels.filter(model => modelIds.includes(model.id)).map(model => model.providerId))] : [...new Set(binding.providerIds)];
    const providers = this.listProviders();
    if (providerIds.some(providerId => typeof providerId !== 'string' || !providers.some(provider => provider.id === providerId))) throw new Error('工具绑定引用了不存在的来源。');
    if (mode === 'direct' && !supportsMultipleSources(binding.id) && (providerIds.length > 1 || binding.enabled && providerIds.length !== 1)) throw new Error('单供应商模式必须选择恰好一个来源。');
    if (binding.claudeDisableTelemetry !== undefined && (binding.id !== 'claude-code' || typeof binding.claudeDisableTelemetry !== 'boolean')) throw new Error('Claude Code 隐私选项无效。');
    const previousClaudePrivacy = this.one('SELECT claude_disable_telemetry FROM bindings WHERE id=?', [binding.id])?.claude_disable_telemetry;
    const claudePrivacy = binding.id === 'claude-code' ? binding.claudeDisableTelemetry ?? previousClaudePrivacy !== 0 : true;
    if (binding.enabled && !providerIds.length) throw new Error('工具配置至少需要选择一个来源。');
    if (modelIds.some(modelId => !providerIds.includes(allModels.find(model => model.id === modelId)!.providerId))) throw new Error('模型过滤必须属于所选来源。');
    const candidate = { ...binding, mode, providerIds, modelIds, modelSelection, enabled: true };
    const defaultModels = binding.enabled ? resolveBindingModels(candidate, allModels, providers) : allModels.filter(model => providerIds.includes(model.providerId) && (modelSelection === 'all' || modelSelection === undefined && !modelIds.length || modelIds.includes(model.id)));
    if (binding.defaultModelId && !defaultModels.some(model => model.id === binding.defaultModelId)) throw new Error('默认模型必须属于工具可用模型。');
    if (!supportsMultipleSources(binding.id) && binding.enabled && !defaultModels.length) throw new Error('请选择支持该工具原生协议的模型。');
    this.mutate(() => this.db.run('UPDATE bindings SET name=?,enabled=?,model_ids=?,default_model_id=?,note=?,mode=?,provider_ids=?,model_selection=?,vscode_sync_scope=?,copilot_sync_scope=?,claude_disable_telemetry=? WHERE id=?',
      [TOOL_NAMES[binding.id], Number(binding.enabled), JSON.stringify(modelIds), binding.defaultModelId, typeof binding.note === 'string' ? binding.note.slice(0, 1000) : '',
        mode, JSON.stringify(providerIds), modelSelection ?? null, syncScope, copilotScope, Number(claudePrivacy), binding.id]));
  }
  private pruneBindings(onlyTools?: Set<ToolId>): void {
    const models = this.listModels();
    const providers = this.listProviders();
    const existing = new Set(models.map(model => model.id));
    for (const binding of this.allBindings()) {
      if (onlyTools && !onlyTools.has(binding.id)) continue;
      const providerIds = (binding.providerIds ?? []).filter(providerId => providers.some(provider => provider.id === providerId));
      const modelIds = binding.modelIds.filter(modelId => existing.has(modelId) && providerIds.includes(models.find(model => model.id === modelId)!.providerId));
      const enabled = binding.enabled && providerIds.length > 0 && (supportsMultipleSources(binding.id) || providerIds.length === 1) && (binding.modelSelection === 'all' || !binding.modelIds.length || modelIds.length > 0);
      const candidate = { ...binding, enabled, providerIds, modelIds };
      const defaultId = resolveBindingModels({ ...candidate, enabled: true }, models, providers).some(model => model.id === binding.defaultModelId) ? binding.defaultModelId : '';
      this.db.run('UPDATE bindings SET enabled=?,provider_ids=?,model_ids=?,default_model_id=? WHERE id=?',
        [Number(enabled), JSON.stringify(providerIds), JSON.stringify(modelIds), defaultId, binding.id]);
    }
  }
  close(): void { if (!this.closed) { this.persist(); this.db.close(); this.closed = true; } }
}

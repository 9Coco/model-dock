import { replacePrivateFile } from './private-file';
import { migrateLegacyConfigBackups, recoverConfigJournal, transactConfigFiles } from './config-journal';
import { lstatSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import type { ConfigPreview, Model, Provider, ProviderSecret, ToolBinding } from '../shared/types';
import { bindingConnectionPolicy, resolveBindingModels } from '../shared/bindings';
import { nativeClaudeBaseUrl } from '../shared/claude';
import { modelDisplayLabel } from '../shared/model-names';
import { anthropicBaseUrl } from './anthropic-endpoint';

export interface ClaudeConfigStore {
  listModels(): Model[];
  listBindings(): ToolBinding[];
  listProviders?(): Provider[];
  getProvider?(id: string): Provider | undefined;
  getSecret?(id: string): ProviderSecret | undefined;
  getManagedState?<T>(key: string, fallback: T): T;
  setManagedState?(key: string, value: unknown): void;
  createManagedBackup?(kind: string, value: unknown): string;
}
export interface ClaudeConfigHistoryStore {
  getManagedState<T>(key: string, fallback: T): T;
  setManagedState(key: string, value: unknown): void;
  createManagedBackup(kind: string, value: unknown): string;
}
export interface ClaudeConfigOptions {
  claudeConfigDir?: string;
  /** 修改点：仅供主进程事务测试，不能由渲染进程传入。 */
  beforeCommit?: () => void;
  afterFileCommit?: (index: number, path: string) => void;
}

const maximumFileSize = 2 * 1024 * 1024;
const telemetryKey = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC';
const modelEnvKeys = ['ANTHROPIC_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL', 'CLAUDE_CODE_SUBAGENT_MODEL'] as const;
const competingEnvKeys = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'ANTHROPIC_SMALL_FAST_MODEL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_USE_ANTHROPIC_AWS'] as const;
const envKeys = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', ...modelEnvKeys, ...competingEnvKeys] as const;
const bridgeEnvKeys = ['MAX_THINKING_TOKENS', 'CLAUDE_CODE_DISABLE_ADAPTIVE_THINKING', 'CLAUDE_CODE_DISABLE_THINKING'] as const;
const stringRootKeys = ['model', 'apiKeyHelper'] as const;
const pickerRootKeys = ['availableModels', 'modelPicker'] as const;
const rootKeys = [...stringRootKeys, ...pickerRootKeys] as const;
const allowedFields = new Set([...envKeys.map(key => `env.${key}`), ...bridgeEnvKeys.map(key => `env.${key}`), ...rootKeys]);
type Settings = Record<string, unknown> & { env?: Record<string, string> };
interface ClaudeModelPicker { options: { model: string; label: string }[]; replaceBuiltInOptions: true }
interface Value { present: boolean; value?: unknown }
interface FieldHistory { before: Value; applied: Value }
interface ClaudeHistory { version: 1; target: string; envWasPresent: boolean; fields: Record<string, FieldHistory> }

function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === 'object' && !Array.isArray(value); }
export function claudeConfigDirectory(homeDirectory = homedir(), override?: string): string {
  // 修改点：测试传入独立 home 时不读取真实用户的 CLAUDE_CONFIG_DIR。
  const configured = override ?? (homeDirectory === homedir() ? process.env.CLAUDE_CONFIG_DIR : undefined);
  return configured?.trim() ? resolve(configured.trim()) : join(homeDirectory, '.claude');
}
export function claudeHistoryKey(target: string): string {
  const normalized = process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target);
  return `tool-config:claude-code:${createHash('sha256').update(normalized).digest('hex')}`;
}
function selection(store: ClaudeConfigStore, revealKey: boolean): { binding: ToolBinding; env: Record<string, string>; model: string; authMode: 'api-key' | 'bearer'; availableModels: string[]; modelPicker: ClaudeModelPicker } | null {
  const binding = store.listBindings().find(item => item.id === 'claude-code');
  if (!binding) throw new Error('找不到 Claude Code 的配置。');
  if (!binding.enabled) return null;
  const allModels = store.listModels();
  const providers = store.listProviders?.() ?? (store.getProvider ? [...new Set(binding.providerIds ?? allModels.map(model => model.providerId))].flatMap(id => { const provider = store.getProvider!(id); return provider ? [provider] : []; }) : undefined);
  const models = resolveBindingModels(binding, allModels, providers);
  const requestedProviderIds = [...new Set(binding.providerIds ?? models.map(model => model.providerId))];
  if (requestedProviderIds.length !== 1) throw new Error('Claude Code 单一来源模式必须选择恰好一个模型来源。');
  const provider = providers?.find(item => item.id === requestedProviderIds[0]);
  if (!provider?.enabled || provider.kind !== 'openai-compatible') throw new Error('Claude Code 需要已启用的模型来源。');
  if (provider.messagesAuth !== undefined && !['api-key', 'bearer'].includes(provider.messagesAuth)) throw new Error('Claude Code Messages 鉴权方式无效。');
  if (!models.length || bindingConnectionPolicy(binding, allModels, providers).groups[0]?.connection !== 'direct-api') throw new Error('Claude Code 需要至少一个可用的原生 Messages 模型。');
  const authMode = provider.messagesAuth === 'api-key' ? 'api-key' : 'bearer';
  const chosen = binding.defaultModelId ? models.find(model => model.id === binding.defaultModelId) : models[0];
  if (!chosen) throw new Error('Claude Code 默认模型必须属于所选来源的可用模型。');
  const model = chosen.upstreamId;
  if (!model.trim() || /[\x00-\x1f\x7f]/.test(model)) throw new Error('Claude Code 模型标识无效。');
  const key = revealKey ? store.getSecret?.(provider.id)?.apiKey : '__PROVIDER_API_KEY__';
  if (!key || typeof key !== 'string') throw new Error('Claude Code 直连供应商尚未填写 API Key。');
  // 修改点：Claude 原生 SDK 会追加 /v1/messages；只剥离末尾 /v1，保留套餐专属路径。
  // 修改点：推理测试和客户端必须使用同一鉴权头，不同时写入两套凭据触发原生身份冲突。
  const env: Record<string, string> = { ANTHROPIC_BASE_URL: anthropicBaseUrl(nativeClaudeBaseUrl(provider) ?? provider.baseUrl), [authMode === 'api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN']: key };
  for (const name of modelEnvKeys) env[name] = model;
  // 修改点：隐私选择独立保留，取消来源或还原模型配置时不重新开启遥测。
  // 该开关按“非空”判断，不能用字符串 0/false 关闭，取消勾选时必须删除。
  if (binding.claudeDisableTelemetry !== false) env[telemetryKey] = '1';
  // 修改点：直连也发布供应商的真实模型 ID，SDK 模型发现不能只依靠默认模型和角色映射。
  const modelId = (item: Model) => item.upstreamId;
  const options = models.filter((item, index) => models.findIndex(other => modelId(other) === modelId(item)) === index)
    .map(item => ({ model: modelId(item), label: modelDisplayLabel(item, provider) }));
  if (options.some(item => !item.model.trim() || /[\x00-\x1f\x7f]/.test(item.model))) throw new Error('Claude Code 模型标识无效。');
  return { binding, env, model, authMode,
    availableModels: options.map(item => item.model), modelPicker: { options, replaceBuiltInOptions: true } };
}

export function buildClaudeConfig(store: ClaudeConfigStore, revealKey = false): ConfigPreview {
  const selected = selection(store, revealKey);
  return { filename: 'modeldock-claude-code.json', canApply: true,
    content: JSON.stringify(selected ? { model: selected.model, env: selected.env, availableModels: selected.availableModels, modelPicker: selected.modelPicker } : {}, null, 2),
    instructions: selected
      ? 'Claude Code TUI 使用单个 API 供应商的 Anthropic Messages 原生兼容入口。千问、火山与 DeepSeek 使用各自协议专属地址并复用已保存的 API Key，其他工具的 OpenAI 地址保持原值。'
        + (selected.authMode === 'api-key' ? '鉴权使用 ANTHROPIC_API_KEY 对应的 x-api-key 请求头；原生交互模式可能要求首次确认 API Key。' : '鉴权使用 ANTHROPIC_AUTH_TOKEN 对应的 Authorization: Bearer 请求头。')
        + '服务地址标准化为 SDK 追加 /v1/messages 前的根地址；默认模型与 Sonnet、Opus、Haiku、子代理角色均使用所选真实上游 ID。'
        + '已启用模型写入 availableModels 与 modelPicker，可用 /model 切换。模型选择器要求 Claude Code v2.1.242 或更高版本，旧版可用 /model <模型 ID> 或 --model 切换。'
        + '预览隐藏密钥，导出或应用才写入所用凭据。同步仅合并用户 settings.json，不修改登录、权限、Hooks、MCP 或插件。冲突的另一种鉴权变量、OAuth、云供应商开关及 apiKeyHelper 会暂时移除并保存恢复记录；取消来源会恢复此前未被外部修改的字段。'
        + (selected.binding.claudeDisableTelemetry === false ? '当前未启用非必要联网关闭总开关，其他独立隐私选项保留。' : '默认关闭遥测、错误上报、反馈等非必要联网，并关闭自动更新；这不停止供应商模型请求，也不改变 WebFetch 域名安全检查。')
        + '重启 Claude Code 后用 /status 核对地址、凭据来源和模型。项目、托管设置、命令行以及继承环境可能影响最终配置。'
      : '取消来源会撤销仍属于 ModelDock 的路由与模型字段，恢复其原值；用户后续修改、登录、权限、Hooks、MCP 和隐私设置保留。没有管理记录时不修改现有配置。',
  };
}

function metadata(path: string) {
  try { return lstatSync(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function safeDirectory(path: string): void {
  for (let current = resolve(path); ; current = dirname(current)) {
    const info = metadata(current);
    if (info && (info.isSymbolicLink() || !info.isDirectory())) throw new Error('Claude Code 配置目录或父目录是链接或非目录，未修改原文件。');
    if (dirname(current) === current) break;
  }
}
function readFile(path: string): string | null {
  safeDirectory(dirname(path));
  const info = metadata(path);
  if (!info) return null;
  if (info.isSymbolicLink() || !info.isFile() || info.nlink !== 1 || info.size > maximumFileSize) throw new Error('Claude Code 配置文件类型或大小不受支持，未修改原文件。');
  return readFileSync(path, 'utf8');
}
function parseSettings(text: string | null): Settings {
  if (text !== null && Buffer.byteLength(text, 'utf8') > maximumFileSize) throw new Error('Claude Code 配置文件过大，未修改原文件。');
  let value: unknown;
  try { value = text === null ? {} : JSON.parse(text); }
  catch { throw new Error('Claude Code 配置不是有效的 JSON，未修改原文件。'); }
  if (!record(value) || value.env !== undefined && (!record(value.env) || Object.values(value.env).some(item => typeof item !== 'string'))
    || stringRootKeys.some(key => value[key] !== undefined && typeof value[key] !== 'string')
    || value.availableModels !== undefined && (!Array.isArray(value.availableModels) || value.availableModels.some(item => typeof item !== 'string'))
    || value.modelPicker !== undefined && !record(value.modelPicker)) throw new Error('Claude Code 模型或 env 配置格式有误，未修改原文件。');
  return value as Settings;
}
function validValue(value: unknown): value is Value {
  return record(value) && typeof value.present === 'boolean' && Object.keys(value).every(key => key === 'present' || key === 'value')
    && (value.present ? value.value !== undefined : value.value === undefined);
}
function validateHistory(value: unknown, target: string): ClaudeHistory | null {
  if (value === null) return null;
  if (!record(value) || value.version !== 1 || value.target !== target || typeof value.envWasPresent !== 'boolean' || !record(value.fields)
    || Object.entries(value.fields).some(([key, field]) => !allowedFields.has(key) || !record(field) || !validValue(field.before) || !validValue(field.applied)
      || [field.before, field.applied].some(entry => entry.present && (key === 'availableModels' ? !Array.isArray(entry.value) || entry.value.some(item => typeof item !== 'string') : key === 'modelPicker' ? !record(entry.value) : typeof entry.value !== 'string')))) throw new Error('Claude Code 配置恢复记录无效，未修改原文件。');
  return value as unknown as ClaudeHistory;
}
function fieldValue(settings: Settings, field: string): Value {
  const env = field.startsWith('env.'), key = env ? field.slice(4) : field;
  const source = env ? settings.env : settings;
  return source && Object.hasOwn(source, key) ? { present: true, value: structuredClone(source[key]) } : { present: false };
}
function equalValue(a: Value, b: Value): boolean { return a.present === b.present && JSON.stringify(a.value) === JSON.stringify(b.value); }
function writeField(settings: Settings, field: string, value: Value): void {
  const env = field.startsWith('env.'), key = env ? field.slice(4) : field;
  if (env && !settings.env && value.present) settings.env = {};
  const target = env ? settings.env : settings;
  if (!target) return;
  if (value.present) (target as Record<string, unknown>)[key] = structuredClone(value.value); else delete target[key];
}
function replaceFile(path: string, content: string | null): void {
  safeDirectory(dirname(path));
  replacePrivateFile(path, content);
}
function readHistory(store: ClaudeConfigHistoryStore, target: string): ClaudeHistory | null {
  return recoverConfigJournal(store, claudeHistoryKey(target), [target], value => validateHistory(value, target), readFile, replaceFile);
}
export function recoverClaudeConfig(store: ClaudeConfigHistoryStore, homeDirectory = homedir(), options: ClaudeConfigOptions = {}): void {
  readHistory(store, join(claudeConfigDirectory(homeDirectory, options.claudeConfigDir), 'settings.json'));
}
function transact(store: ClaudeConfigHistoryStore, target: string, _backups: string, original: string | null, output: string | null,
  before: ClaudeHistory | null, after: ClaudeHistory | null, options: ClaudeConfigOptions, _official: boolean): string {
  migrateLegacyConfigBackups(store, _backups, /^claude-code-(?:official-)?[0-9]+-[a-f0-9]{8}\.bak$/, 'claude-config-legacy');
  transactConfigFiles({ store, key: claudeHistoryKey(target), kind: 'claude-config', before, after,
    files: [{ path: target, before: original, after: output }], read: readFile, write: replaceFile,
    beforeCommit: options.beforeCommit, afterFileCommit: options.afterFileCommit });
  return target;
}
function rollbackManaged(settings: Settings, history: ClaudeHistory | null, official: boolean): void {
  if (!history) return;
  for (const [field, saved] of Object.entries(history.fields)) {
    // 修改点：仅撤销仍等于上次托管值的字段；后续手工修改始终保留。
    if (equalValue(fieldValue(settings, field), saved.applied)) writeField(settings, field, official ? { present: false } : saved.before);
  }
  if (settings.env && !Object.keys(settings.env).length && !history.envWasPresent) delete settings.env;
}

export function applyClaudeConfig(store: ClaudeConfigStore, backups: string, homeDirectory = homedir(), options: ClaudeConfigOptions = {}): string {
  if (!store.getManagedState || !store.setManagedState || !store.createManagedBackup) throw new Error('Claude Code 同步需要安全的配置恢复记录存储，未修改原文件。');
  const stateStore = store as ClaudeConfigStore & ClaudeConfigHistoryStore;
  const target = join(claudeConfigDirectory(homeDirectory, options.claudeConfigDir), 'settings.json');
  const selected = selection(store, true), history = readHistory(stateStore, target);
  const original = readFile(target), settings = parseSettings(original);
  if (!selected) {
    if (!history) return target;
    rollbackManaged(settings, history, false);
    const output = original === null && !Object.keys(settings).length ? null : JSON.stringify(settings, null, 2) + '\n';
    parseSettings(output);
    return transact(stateStore, target, backups, original, output, history, null, options, false);
  }
  const next: ClaudeHistory = { version: 1, target, envWasPresent: history?.envWasPresent ?? Object.hasOwn(settings, 'env'), fields: {} };
  const desired = new Map<string, Value>([['model', { present: true, value: selected.model }], ['apiKeyHelper', { present: false }]]);
  // 修改点：更新模型选择器，原有列表只在取消来源时按管理记录恢复。
  for (const field of pickerRootKeys) desired.set(field, { present: true, value: selected[field] });
  for (const key of envKeys) desired.set(`env.${key}`, Object.hasOwn(selected.env, key) ? { present: true, value: selected.env[key] } : { present: false });
  for (const key of bridgeEnvKeys) {
    const field = `env.${key}`;
    // Release only legacy thinking overrides which are still ours.
    const saved = history?.fields[field];
    if (saved && equalValue(fieldValue(settings, field), saved.applied)) writeField(settings, field, saved.before);
  }
  for (const [field, applied] of desired) {
    const current = fieldValue(settings, field), previous = history?.fields[field];
    // 明确重新同步可更新托管值；外部更改成为新的恢复起点，不丢失用户当前选择。
    next.fields[field] = { before: previous && equalValue(current, previous.applied) ? previous.before : current, applied };
    writeField(settings, field, applied);
  }
  if (Object.hasOwn(selected.env, telemetryKey)) settings.env![telemetryKey] = selected.env[telemetryKey];
  else delete settings.env![telemetryKey];
  const output = JSON.stringify(settings, null, 2) + '\n';
  parseSettings(output);
  return transact(stateStore, target, backups, original, output, history, next, options, false);
}

export function restoreClaudeOfficialConfig(store: ClaudeConfigHistoryStore, backups: string, homeDirectory = homedir(), options: ClaudeConfigOptions = {}): string {
  const target = join(claudeConfigDirectory(homeDirectory, options.claudeConfigDir), 'settings.json');
  const history = readHistory(store, target);
  const original = readFile(target), settings = parseSettings(original);
  if (!history) return target;
  // 修改点：官方还原清理仍托管的模型/路由，不重新激活历史第三方来源；隐私选择不变。
  rollbackManaged(settings, history, true);
  const output = original === null && !Object.keys(settings).length ? null : JSON.stringify(settings, null, 2) + '\n';
  parseSettings(output);
  return transact(store, target, backups, original, output, history, null, options, true);
}

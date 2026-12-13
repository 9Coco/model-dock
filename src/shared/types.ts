import type { AppSettings, SettingsSnapshot } from './settings-types';
import type { DiscoveryResult, ModelSelection, AddModelsResult, ParameterPreview } from './catalog-types';
import type { ConnectionResult, ConnectionTestInput } from './connection-types';
export type { ConnectionResult, ConnectionTestInput } from './connection-types';
export type ProviderKind = 'openai-compatible';
export type ToolId = 'codex' | 'opencode' | 'opencode-desktop' | 'vscode' | 'copilot' | 'copilot-cli' | 'claude-code' | 'junie';
export type WireApi = 'chat-completions' | 'responses' | 'messages';
export type ToolMode = 'direct';
/** Thinking levels recognized by client tools (VS Code picker labels these; unknown levels are not written to client configs). */
export const REASONING_EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type ReasoningEffort = typeof REASONING_EFFORTS[number];
export function isReasoningEffort(value: unknown): value is ReasoningEffort {
  return typeof value === 'string' && (REASONING_EFFORTS as readonly string[]).includes(value);
}
/** Keep known levels in first-seen order; non-array or unknown input yields []. */
export function sanitizeReasoningEfforts(value: unknown): ReasoningEffort[] {
  if (!Array.isArray(value)) return [];
  const levels: ReasoningEffort[] = [];
  for (const entry of value) if (isReasoningEffort(entry) && !levels.includes(entry)) levels.push(entry);
  return levels;
}
export type ProviderPresetId = 'custom' | 'openai' | 'anthropic' | 'deepseek' | 'volcengine-agent' | 'volcengine-token' | 'qwen-token' | 'gemini' | 'opencode' | 'opencode-go';
export interface ProviderPreset {
  id: ProviderPresetId;
  name: string;
  category: 'api';
  kind: ProviderKind;
  baseUrl: string;
  defaultWireApi: WireApi;
  note: string;
  docsUrl: string;
}
/** Main-process only. Never return token material in renderer snapshots. */
export interface ProviderSecret {
  apiKey?: string;
}

export interface Provider {
  id: string;
  name: string;
  kind: ProviderKind;
  presetId?: ProviderPresetId;
  baseUrl: string;
  enabled: boolean;
  hasSecret: boolean;
  authStatus: 'ready' | 'missing' | 'signing-in' | 'error';
  note: string;
  /** 修改点：Messages 的鉴权方式与 Claude Code 配置及推理测试保持一致。 */
  messagesAuth?: 'api-key' | 'bearer';
  /** Claude 专属 Messages 基址；留空时使用官方套餐映射或已配置的 Messages 地址。 */
  claudeBaseUrl?: string;
}
export interface ProviderInput {
  id?: string;
  name: string;
  kind: ProviderKind;
  presetId?: ProviderPresetId;
  baseUrl: string;
  enabled: boolean;
  apiKey?: string;
  note?: string;
  messagesAuth?: 'api-key' | 'bearer';
  claudeBaseUrl?: string;
}
/** 修改点：独立输入限制与客户端输出预算；未声明的能力保持未知，不由旧模型迁移推测。 */
export interface ModelSpecs {
  maxInputTokens?: number;
  /** Preferred client output budget, not an additional context allowance. 0/undefined means unknown. */
  maxOutputTokens?: number;
  thinking?: boolean;
  reasoningEffortFormat?: WireApi;
  adaptiveThinking?: boolean;
  minThinkingBudget?: number;
  maxThinkingBudget?: number;
}
export const MODEL_SPEC_FIELDS = ['maxInputTokens', 'maxOutputTokens', 'thinking', 'reasoningEffortFormat', 'adaptiveThinking', 'minThinkingBudget', 'maxThinkingBudget'] as const;
/** Pick only persisted specification keys. Strict writes reject malformed values; tolerant DB reads omit them. */
export function modelSpecs(value: unknown, strict = false): ModelSpecs {
  const result: ModelSpecs = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    if (strict) throw new Error('模型规格参数无效。');
    return result;
  }
  const record = value as Record<string, unknown>;
  for (const key of MODEL_SPEC_FIELDS) {
    if (!Object.hasOwn(record, key)) continue;
    const field = record[key];
    if (field === undefined) continue;
    const valid = key === 'thinking' || key === 'adaptiveThinking' ? typeof field === 'boolean'
      : key === 'reasoningEffortFormat' ? typeof field === 'string' && ['chat-completions', 'responses', 'messages'].includes(field)
        : typeof field === 'number' && Number.isSafeInteger(field) && field >= 0;
    if (!valid) { if (strict) throw new Error('模型规格参数无效。'); continue; }
    Object.assign(result, { [key]: field });
  }
  if (result.minThinkingBudget !== undefined && result.maxThinkingBudget !== undefined && result.minThinkingBudget > result.maxThinkingBudget) {
    if (strict) throw new Error('思考预算下限不能超过上限。');
    delete result.minThinkingBudget; delete result.maxThinkingBudget;
  }
  return result;
}
export interface Model extends ModelSpecs {
  id: string;
  providerId: string;
  upstreamId: string;
  alias: string;
  displayName: string;
  wireApi: WireApi;
  contextWindow: number;
  tools: boolean;
  vision: boolean;
  enabled: boolean;
  /** Thinking levels the model supports, synced to client configs. Empty = no Thinking Effort picker. */
  reasoningEfforts?: ReasoningEffort[];
  /** Level preselected by client tools; must be one of reasoningEfforts. */
  defaultReasoningEffort?: ReasoningEffort;
}
export type ModelInput = Omit<Model, 'id'> & { id?: string };
export interface ToolBinding {
  id: ToolId;
  name: string;
  enabled: boolean;
  mode?: ToolMode;
  providerIds?: string[];
  modelIds: string[];
  /** Explicit selected lists may be empty; omitted keeps legacy empty-means-all behavior. */
  modelSelection?: 'all' | 'selected';
  defaultModelId: string;
  note: string;
  /** VS Code custom endpoints only; other vendors are always preserved. */
  vscodeSyncScope?: 'managed' | 'selected';
  /** Copilot desktop custom sources only; GitHub accounts are never removed. */
  copilotSyncScope?: 'managed' | 'selected';
  /** 修改点：Claude Code 默认关闭遥测和非必要联网；仅在用户同步时写入。 */
  claudeDisableTelemetry?: boolean;
}
export interface Snapshot {
  providers: Provider[];
  models: Model[];
  bindings: ToolBinding[];
  dataDir: string;
  version: string;
}
export interface ConfigPreview {
  filename: string; content: string; instructions: string; canApply: boolean;
  /** Safe, actionable explanation when synchronization is temporarily unavailable. */
  applyUnavailableReason?: string;
}
export type { DiagnosticEntry, DiagnosticQuery, DiagnosticSnapshot } from './diagnostic-types';
export interface ModelDockApi {
  /** Only a fixed failure kind/name can be reported; never arbitrary log text. */
  reportRendererError(input: { kind: 'error' | 'unhandled-rejection'; errorName?: string }): Promise<void>;
  queryDiagnostics(query?: import('./diagnostic-types').DiagnosticQuery): Promise<import('./diagnostic-types').DiagnosticSnapshot>;
  diagnosticsText(query?: import('./diagnostic-types').DiagnosticQuery): Promise<string>;
  exportDiagnostics(query?: import('./diagnostic-types').DiagnosticQuery): Promise<string | null>;
  openDiagnosticsDir(): Promise<void>;
  snapshot(): Promise<Snapshot>;
  saveProvider(input: ProviderInput): Promise<Provider>;
  deleteProvider(id: string): Promise<void>;
  listProviderDuplicates(): Promise<import('./provider-duplicates').ProviderDuplicateGroup[]>;
  mergeProviderDuplicates(providerIds: string[], fingerprint: string): Promise<import('./provider-duplicates').ProviderMergeResult>;
  saveModel(input: ModelInput): Promise<Model>;
  deleteModel(id: string): Promise<void>;
  saveBinding(binding: ToolBinding): Promise<void>;
  testProvider(id: string, input?: ConnectionTestInput): Promise<ConnectionResult>;
  discoverModels(id: string): Promise<DiscoveryResult>;
  previewModelParameters(id: string, includeManufacturer?: boolean): Promise<ParameterPreview>;
  applyModelParameters(id: string, token: string, modelIds: string[], replace: boolean): Promise<number>;
  addDiscoveredModels(id: string, selections: ModelSelection[]): Promise<AddModelsResult>;
  copyText(text: string): Promise<void>;
  /** Explicit reveal/copy actions only; subscription OAuth material is never exposed. */
  copyProviderKey(id: string): Promise<void>;
  revealProviderKey(id: string): Promise<string>;
  copyConnectionKey(tool: ToolId): Promise<void>;
  previewConfig(tool: ToolId): Promise<ConfigPreview>;
  exportConfig(tool: ToolId): Promise<string | null>;
  applyConfig(tool: ToolId): Promise<string>;
  toolSyncUndoStatus(tool: ToolId): Promise<import('./tool-sync-types').ToolSyncUndoStatus>;
  undoToolSync(tool: ToolId): Promise<string>;
  restoreOfficialConfig(tool: ToolId): Promise<string>;
  openDataDir(): Promise<void>;
  getSettings(): Promise<SettingsSnapshot>;
  saveSettings(patch: Partial<AppSettings>): Promise<SettingsSnapshot>;
  rendererReady(): Promise<void>;
}
declare global { interface Window { modelDock: ModelDockApi } }

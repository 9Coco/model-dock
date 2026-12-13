import { openAiBaseUrl } from '../shared/openai-endpoint';
import { readFileSync, existsSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parse as parseToml, stringify as stringifyToml } from '@iarna/toml';
import { parse as parseJsonc, modify, type ParseError } from 'jsonc-parser';
import { editJsonc } from './jsonc-edit';
export { editJsonc } from './jsonc-edit';
import type { ConfigPreview, Model, Provider, ProviderSecret, ReasoningEffort, ToolBinding, ToolId } from '../shared/types';
import { isVsCodeDeepSeekModel, vsCodeDeepSeekModel } from '../shared/vscode-deepseek';
import { bindingConnectionPolicy, resolveBindingModels } from '../shared/bindings';
import { modelDisplayLabel, modelLocalAlias } from '../shared/model-names';
import type { CopilotDesktopPlan } from './copilot-desktop';
import { nativeClaudeBaseUrl } from '../shared/claude';
import { staleOpenCodePaths, ownsOpenCodeProvider } from '../shared/opencode';
import { isOpenCodeTool, openCodeConfigTargets, type OpenCodePathOptions } from './opencode-paths';
import { replacePrivateFile } from './private-file';
import { applyClaudeConfig, buildClaudeConfig } from './claude-config';
import { applyJunieConfig, buildJunieConfig } from './junie-config';
import { applyCopilotCliConfig, buildCopilotCliConfig } from './copilot-cli-config';
import { applyVsCodeFiles, recoverVsCodeConfig, type VsCodeHistoryStore } from './vscode-config';
import { writeVsCodeModelFile } from './vscode-model-file';

import { anthropicEndpoint } from './anthropic-endpoint';
import { isActiveToolId } from '../shared/tool-categories';
// These are client request budgets, not inferred upstream model specifications.
const UNKNOWN_CONTEXT_BUDGET = 32768;
const UNKNOWN_OUTPUT_BUDGET = 4096;
function clientBudget(model: Model) {
  const context = model.contextWindow > 0 ? model.contextWindow : UNKNOWN_CONTEXT_BUDGET;
  const legacyOutput = model.contextWindow > 0 ? Math.max(1, Math.min(16384, Math.floor(context / 4))) : UNKNOWN_OUTPUT_BUDGET;
  // 修改点：显式输出预算不再被旧 16K 默认值截断；输入和输出仍共享上下文。
  const requestedOutput = model.maxOutputTokens !== undefined && model.maxOutputTokens > 0 ? model.maxOutputTokens : legacyOutput;
  return { context, output: Math.max(1, Math.min(requestedOutput, Math.max(1, context - 1))) };
}
function clientInputBudget(model: Model): number {
  const budget = clientBudget(model), available = Math.max(0, budget.context - budget.output);
  return model.maxInputTokens !== undefined && model.maxInputTokens > 0 ? Math.min(model.maxInputTokens, available) : available;
}
function clientBudgetNotice(models: Model[]): string {
  return models.some(model => model.contextWindow === 0)
    ? '上下文未知的模型使用 32K（32768）上下文 / 4K（4096）输出的客户端配置预算；这不是上游模型规格或调用能力验证，可在模型编辑中填写实际上下文后重新生成配置。'
    : '';
}
interface AdapterStore {
  dataDir?: string;
  listModels(): Model[]; listBindings(): ToolBinding[];
  listProviders?(): Provider[]; getProvider?(id: string): Provider | undefined; getSecret?(id: string): ProviderSecret | undefined;
  getManagedState?<T>(key: string, fallback: T): T; setManagedState?(key: string, value: unknown): void; createManagedBackup?(kind: string, value: unknown): string;
}
const selectionFields = ['model', 'model_provider', 'model_catalog_json'] as const;
type CodexSelectionFields = Partial<Record<typeof selectionFields[number], string>>;
interface CodexSelectionHistory { version: 1; target: string; fields: CodexSelectionFields }
export function codexHistoryKey(target: string): string { return `tool-config:codex:${createHash('sha256').update(process.platform === 'win32' ? resolve(target).toLowerCase() : resolve(target)).digest('hex')}`; }
function selectionFieldsFrom(value: Record<string, unknown>): CodexSelectionFields {
  const fields: CodexSelectionFields = {};
  for (const key of selectionFields) if (value[key] !== undefined) {
    if (typeof value[key] !== 'string') throw new Error('Codex 模型选择字段格式有误，未修改原文件。');
    fields[key] = value[key] as string;
  }
  return fields;
}
function readCodexHistory(store: AdapterStore, target: string): CodexSelectionHistory | null {
  const value = store.getManagedState?.<unknown>(codexHistoryKey(target), null) ?? null;
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Codex 配置恢复记录无效，未修改原文件。');
  const history = value as CodexSelectionHistory;
  if (history.version !== 1 || history.target !== target || !history.fields || typeof history.fields !== 'object' || Array.isArray(history.fields) || Object.keys(history.fields).some(key => !selectionFields.includes(key as typeof selectionFields[number]))) throw new Error('Codex 配置恢复记录无效，未修改原文件。');
  selectionFieldsFrom(history.fields);
  return history;
}
export function ownsCodexCatalog(raw: string): boolean {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value.models) && value.models.length > 0 && value.models.every((model: any) => typeof model.description === 'string' && model.description.startsWith('ModelDock · '));
  } catch { return false; }
}
function modelProvider(store: AdapterStore, model: Model): Provider | undefined {
  return store.getProvider?.(model.providerId) ?? store.listProviders?.().find(item => item.id === model.providerId);
}
function selected(store: AdapterStore, id: ToolId, allowEmpty = false) {
  if (!isActiveToolId(id)) throw new Error('不支持此工具。');
  const binding = store.listBindings().find(b => b.id === id);
  if (!binding || !binding.enabled && !allowEmpty) throw new Error('请先启用此工具并保存模型选择。');
  const models = resolveBindingModels(binding, store.listModels(), store.listProviders?.());
  if (id === 'codex' && binding.enabled && !models.length && !!(binding.providerIds?.length || binding.modelIds.length)) throw new Error('Codex 直连需要原生 Responses API。');
  if (!models.length && !allowEmpty) throw new Error('请至少选择一个模型。');
  return { binding, models };
}
interface ClientGroup { id: string; name: string; base: string; key: string; models: Model[]; singleSource: Provider }
function connectionGroups(store: AdapterStore, tool: ToolId, binding: ToolBinding, revealKey: boolean): ClientGroup[] {
  const allModels = store.listModels();
  const providers = store.listProviders?.() ?? [...new Set(allModels.map(model => model.providerId))].flatMap(id => {
    const provider = store.getProvider?.(id);
    return provider ? [provider] : [];
  });
  const policy = bindingConnectionPolicy(binding, allModels, providers);
  return policy.groups.filter(group => group.modelIds.length > 0).map(group => {
    const provider = providers.find(item => item.id === group.providerIds[0]);
    if (!provider?.enabled || provider.kind !== 'openai-compatible' || group.providerIds.length !== 1 || group.connection !== 'direct-api') {
      throw new Error('供应商直连配置无效，请重新选择。');
    }
    const models = allModels.filter(model => group.modelIds.includes(model.id)).map(model => ({
      ...model, displayName: modelDisplayLabel(model, provider), alias: model.upstreamId,
    }));
    const id = `modeldock-${encodeURIComponent(provider.id)}`;
    const name = `ModelDock · ${provider.name}`;
    const base = tool === 'claude-code' ? nativeClaudeBaseUrl(provider) ?? provider.baseUrl
      : tool === 'vscode' || tool === 'copilot-cli' ? provider.baseUrl : openAiBaseUrl(provider.baseUrl);
    if (!base) throw new Error('请先为供应商填写协议对应的地址。');
    const key = revealKey ? store.getSecret?.(provider.id)?.apiKey : '__PROVIDER_API_KEY__';
    if (!key || /[\x00-\x1f\x7f]/.test(key)) throw new Error('直连供应商尚未填写有效的 API Key。');
    return { id, name, base, key, singleSource: provider, models };
  });
}
export function ownsVsCodeProvider(row: unknown): boolean {
  if (!row || typeof row !== 'object') return false;
  const provider = row as Record<string, unknown>;
  return provider.vendor === 'customendpoint' && typeof provider.name === 'string' && (provider.name === 'ModelDock' || provider.name.startsWith('ModelDock · '));
}
/** Only call from a trusted main-process copy/export action. */
export function connectionKey(store: AdapterStore, tool: ToolId): string {
  const { binding } = selected(store, tool);
  const groups = connectionGroups(store, tool, binding, true);
  if (groups.length !== 1) throw new Error('此工具使用多个供应商的独立凭据，请导出配置；没有共用的单一连接密钥。');
  return groups[0].key;
}
/** Codex catalog entries need a label per level; VS Code supplies its own labels. */
const CODEX_REASONING_DESCRIPTIONS: Record<ReasoningEffort, string> = {
  none: 'Disables reasoning', minimal: 'Minimal reasoning effort', low: 'Fast responses with lighter reasoning',
  medium: 'Balances speed and reasoning depth', high: 'Greater reasoning depth for complex problems',
  xhigh: 'Extra high reasoning depth for complex problems', max: 'Maximum reasoning depth for the hardest problems',
};
/** Main-process serializer only; exposing schema fields does not expand client/protocol bindings. */
export function vsCodeModelConfig(model: Model, base: string, key: string, provider?: Provider) {
  const m = vsCodeDeepSeekModel(model, provider);
  const { reasoningEfforts, defaultReasoningEffort } = m;
  const messages = m.wireApi === 'messages';
  const endpointBase = messages ? (provider && nativeClaudeBaseUrl(provider) || base) : openAiBaseUrl(base);
  if (!endpointBase) throw new Error('请填写供应商协议对应的基址。');
  const url = messages ? anthropicEndpoint(endpointBase.replace(/\/v1\/messages\/?$/, ''), '/messages')
    : endpointBase + (m.wireApi === 'responses' ? '/responses' : '/chat/completions');
  const budget = clientBudget(m);
  return {
    id: m.alias, name: m.displayName || m.alias, apiType: m.wireApi, url,
    toolCalling: m.tools, vision: m.vision,
    // Use the full window when both published limits add up. A separately
    // smaller input cap takes precedence over the theoretical total.
    ...(clientInputBudget(m) + budget.output === budget.context
      ? { contextWindow: budget.context } : { maxInputTokens: clientInputBudget(m) }),
    maxOutputTokens: budget.output,
    requestHeaders: messages && provider?.messagesAuth === 'api-key' ? { 'x-api-key': key } : { authorization: `Bearer ${key}` },
    ...(messages ? { adaptiveThinking: m.adaptiveThinking, minThinkingBudget: m.minThinkingBudget, maxThinkingBudget: m.maxThinkingBudget } : {}),
    ...(m.thinking !== undefined || reasoningEfforts?.length
      ? { thinking: m.thinking ?? true } : {}),
    // The effort field must match the protocol used by the generated profile.
    ...(reasoningEfforts?.length ? { supportsReasoningEffort: [...reasoningEfforts], ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}), reasoningEffortFormat: m.wireApi } : {}),
  };
}
function vscode(store: AdapterStore, groups: ClientGroup[]) {
  // VS Code customendpoint apiKey references its secret storage. requestHeaders
  // preserve the existing explicit synchronization credential contract.
  return groups.map(group => ({ name: group.name, vendor: 'customendpoint', apiKey: group.key,
    models: group.models.map(model => vsCodeModelConfig(model, group.base, group.key, modelProvider(store, model))) }));
}
function nativeCopilotId(namespace: string, kind: 'provider' | 'model', id: string): string {
  const value = createHash('sha1').update(`ModelDock/Copilot/v1/${namespace}/${kind}/${id}`).digest().subarray(0, 16);
  value[6] = (value[6] & 0x0f) | 0x50; value[8] = (value[8] & 0x3f) | 0x80;
  const hex = value.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
/** Only the main process requests revealed keys for native synchronization. */
export function buildCopilotDesktopPlan(store: AdapterStore, revealKey = false, binding = selected(store, 'copilot', true).binding): CopilotDesktopPlan {
  const groups = connectionGroups(store, 'copilot', binding, revealKey);
  const namespace = store.dataDir ? (process.platform === 'win32' ? resolve(store.dataDir).toLowerCase() : resolve(store.dataDir)) : 'adapter-fixture';
  const originals = store.listModels();
  return { providers: groups.map(group => {
    const id = nativeCopilotId(namespace, 'provider', group.id);
    const source = group.singleSource;
    return { id, name: source.name, nameMode: 'source' as const, baseUrl: group.base, apiKey: group.key, models: group.models.map(model => {
      const original = originals.find(value => value.id === model.id) ?? model;
      const budget = clientBudget(model);
      return { id: nativeCopilotId(namespace, 'model', `${group.id}/${model.id}`),
        modelId: modelLocalAlias(original),
        wireModel: model.upstreamId,
        displayName: modelDisplayLabel(original),
        supportsVision: model.vision,
        wireApi: model.wireApi === 'responses' ? 'responses' as const : 'chat' as const,
        // The native registry has independent prompt and output limits. A missing
        // total context must not discard either configured limit or cap it at 32K.
        contextWindow: model.contextWindow > 0 ? clientInputBudget(model) : model.maxInputTokens || 0,
        maxOutputTokens: model.contextWindow > 0 ? budget.output : model.maxOutputTokens || UNKNOWN_OUTPUT_BUDGET,
        ...(model.reasoningEfforts?.length ? { supportedReasoningEfforts: [...model.reasoningEfforts] } : {}),
      };
    }) };
  }) };
}
// OpenCode 2.x selects its runtime per model. Keep one native provider and
// credential when the same service exposes both Chat and Responses.
function openCodePackage(model: Model) {
  return model.wireApi === 'responses' ? '@opencode/ai/providers/openai-compatible/responses' : '@opencode/ai/providers/openai-compatible';
}
function openCodeProvider(group: ClientGroup) {
  const ids = new Set<string>();
  for (const model of group.models) {
    if (ids.has(model.upstreamId)) throw new Error('OpenCode 同一供应商下的模型 ID 重复，请在同步模型中只选择一个版本。');
    ids.add(model.upstreamId);
  }
  return {
    name: group.name, package: openCodePackage(group.models[0]),
    settings: { baseURL: group.base, apiKey: group.key },
    models: Object.fromEntries(group.models.map(model => {
      const budget = clientBudget(model);
      return [model.upstreamId, {
        name: model.displayName || model.upstreamId, package: openCodePackage(model),
        limit: { ...budget, ...(model.maxInputTokens ? { input: clientInputBudget(model) } : {}) },
        capabilities: { tools: model.tools, input: model.vision ? ['text', 'image'] : ['text'], output: ['text'] },
        ...(model.reasoningEfforts?.length ? {
          variants: model.reasoningEfforts.map(reasoningEffort => ({ id: reasoningEffort, settings: { reasoningEffort } })),
          ...(model.defaultReasoningEffort ? { settings: { reasoningEffort: model.defaultReasoningEffort } } : {}),
        } : {}),
      }];
    })),
  };
}
export function buildConfig(store: AdapterStore, tool: ToolId, revealKey = false, homeDirectory = homedir(), options: OpenCodePathOptions & { junieHome?: string; copilotCliHome?: string; copilotCliProvidersConfig?: string } = {}): ConfigPreview {
  if (tool === 'claude-code') return buildClaudeConfig(store, revealKey);
  if (tool === 'junie') return buildJunieConfig(store, revealKey, homeDirectory, { junieHome: options.junieHome });
  if (tool === 'copilot-cli') return buildCopilotCliConfig(store, revealKey, homeDirectory, { copilotHome: options.copilotCliHome, providersConfig: options.copilotCliProvidersConfig });
  const selection = selected(store, tool, true);
  const { binding } = selection;
  if (binding.vscodeSyncScope !== undefined && !['managed', 'selected'].includes(binding.vscodeSyncScope)) throw new Error('VS Code 同步范围无效。');
  const groups = connectionGroups(store, tool, binding, revealKey);
  const models = groups.flatMap(group => group.models);
  const first = groups[0];
  const connection = !groups.length ? '没有选择供应商，应用将清理本工具中由 ModelDock 管理的分组。'
    : '按供应商直连，使用真实模型 ID。预览隐藏密钥，导出或应用时写入 API Key。';
  const defaultModel = models.find(m => m.id === binding.defaultModelId) ?? models[0];
  if (tool === 'vscode') return {
    filename: 'modeldock-vscode.json', content: JSON.stringify(vscode(store, groups), null, 2), canApply: true,
    instructions: connection + '使用 VS Code Copilot Chat 的 Custom Endpoint schema；凭据随每个模型的 requestHeaders 写入（apiKey 明文字段会被 VS Code 当作秘密存储引用忽略）。'
      + (binding.vscodeSyncScope !== 'selected' ? '当前范围仅替换 ModelDock 分组，保留其他自定义来源。' : '当前范围仅保留所选自定义供应商：原文件先备份，所有 customendpoint 分组会替换为当前选择；保留其他 vendor 和注释。')
      + '模型写入 Code/User/chatLanguageModels.json，其他 profile 需在对应的模型配置文件中手动合并导出内容。同步后重新加载窗口。'
      + (models.some(model => isVsCodeDeepSeekModel(model, modelProvider(store, model)))
        ? 'DeepSeek 官方模型使用 OpenAI Chat Completions，保留已设置的思考档位。重新同步并重新加载窗口后，请在新聊天中选择该模型。' : '')
      + 'Copilot 模式需在 VS Code 设置中启用 chat.agentHost.byokModels.enabled。'
      + clientBudgetNotice(models),
  };
  if (isOpenCodeTool(tool)) {
    const providers = Object.fromEntries(groups.map(group => [group.id, openCodeProvider(group)]));
    const defaultGroup = defaultModel && groups.find(group => group.models.some(model => model.id === defaultModel.id));
    let targetNotice: string, canApply = true;
    try { targetNotice = `配置目标：${openCodeConfigTargets(tool, homeDirectory, options).target}。`; }
    catch (error) { canApply = false; targetNotice = `${error instanceof Error ? error.message : '配置路径无法确认。'}当前仅支持预览和导出。`; }
    return { filename: tool === 'opencode-desktop' ? 'modeldock-opencode-desktop.json' : 'modeldock-opencode.json', canApply,
      content: JSON.stringify({ $schema: 'https://opencode.ai/config.json', ...(defaultGroup ? { model: `${defaultGroup.id}/${defaultModel.alias}` } : {}), providers, ...(groups.length ? { enabled_providers: Object.keys(providers) } : {}) }, null, 2),
      instructions: targetNotice + `${tool === 'opencode-desktop' ? 'Desktop 本机默认服务；自定义启动环境、远程或 WSL 服务需在对应环境配置。' : 'TUI 配置；自定义路径只影响使用该路径的终端。'}未设置独立路径时两端共享全局配置，最近一次同步同时影响两端。完全退出并重新打开客户端后在新会话选择模型。` + connection + '按 OpenCode 2.x 的 providers 格式合并，仅更新 ModelDock 来源，保留其他供应商、MCP 和现有注释。' + clientBudgetNotice(models),
    };
  }
  if (tool === 'copilot') {
    return { filename: 'modeldock-copilot-desktop.json', canApply: true,
      content: JSON.stringify(buildCopilotDesktopPlan(store, revealKey), null, 2),
      instructions: connection + '请先运行 GitHub Copilot 桌面应用。同步通过原生接口管理供应商与模型，凭据由 Copilot 保存到系统凭据存储。'
        + (binding.copilotSyncScope !== 'selected' ? '只更新 ModelDock 管理的来源，保留其他自定义来源。' : '只保留所选自定义供应商：清理旧自定义来源前，私有加密备份其原生配置和凭据；保留 GitHub 内置模型和账号。')
        + '此内容是原生同步计划，预览隐藏凭据；无需在 Copilot 中再次填写配置。同步后在模型选择器中选择模型，ModelDock 首选不会替换已经打开的聊天模型。清理来源不删除聊天正文，旧会话与被移除来源的关联可能由 Copilot 解除。',
    };
  }
  if (!models.length) return { filename: 'modeldock-codex.toml', content: '', canApply: true,
    instructions: '移除 ModelDock 供应商配置并保留原生授权、MCP 和其他供应商。仍使用 ModelDock 时恢复本机记录的原模型选择；旧版没有恢复记录时回到 Codex 原生默认配置。用户已切换其他供应商时保留当前选择。',
  };
  const responses = models.filter(m => m.wireApi === 'responses');
  if (!responses.length) throw new Error('Codex 接入需要 Responses 模型，请在供应商模型设置中配置协议后再选择。');
  const chosen = responses.find(m => m.id === binding.defaultModelId) ?? responses[0];
  return { filename: 'modeldock-codex.toml', canApply: true,
    content: stringifyToml({ model: chosen.alias, model_provider: 'modeldock', model_providers: { modeldock: {
      name: 'ModelDock', base_url: first.base, wire_api: 'responses', requires_openai_auth: false,
      experimental_bearer_token: first.key,
    } } }),
    instructions: connection + '应用会合并 ~/.codex/config.toml，保留 MCP 等其他设置并备份原文件，同时生成模型目录。此接入只发布 Responses 模型；更改后重启 Codex CLI/桌面服务。'
      + (responses.some(model => model.contextWindow === 0) ? '上下文未知的模型省略可选上下文字段；可在模型编辑中填写实际上下文后重新生成配置。' : ''),
  };
}
export function applyConfig(store: AdapterStore, tool: ToolId, appData: string, backups: string, homeDirectory = homedir(), options: OpenCodePathOptions & { codexHome?: string; configHome?: string; claudeConfigDir?: string; junieHome?: string; copilotCliHome?: string; copilotCliProvidersConfig?: string } = {}): string {
  if (tool === 'claude-code') return applyClaudeConfig(store, backups, homeDirectory, { claudeConfigDir: options.claudeConfigDir });
  if (tool === 'junie') return applyJunieConfig(store, backups, homeDirectory, { junieHome: options.junieHome });
  if (tool === 'copilot-cli') return applyCopilotCliConfig(store, backups, homeDirectory, { copilotHome: options.copilotCliHome, providersConfig: options.copilotCliProvidersConfig });
  if (tool === 'copilot') throw new Error('Copilot 桌面配置需要通过运行中的原生接口同步。');
  const vscodeHistory = tool === 'vscode' && store.getManagedState && store.setManagedState && store.createManagedBackup ? store as VsCodeHistoryStore : undefined;
  if (vscodeHistory) recoverVsCodeConfig(vscodeHistory, appData);
  const config = buildConfig(store, tool, true, homeDirectory, options);
  if (!config.canApply) throw new Error(isOpenCodeTool(tool) ? config.instructions : '此工具暂支持预览和导出，请通过其配置入口合并。');
  // OpenCode 同步和还原使用同一 XDG 配置根。
  const target = tool === 'vscode' ? join(appData, 'Code', 'User', 'chatLanguageModels.json')
    : isOpenCodeTool(tool) ? openCodeConfigTargets(tool, homeDirectory, options).target : join(options.codexHome ?? join(homeDirectory, '.codex'), 'config.toml');
  const original = existsSync(target) ? readFileSync(target, 'utf8') : null;
  let output: string;
  let companion: { path: string; content: string | null; original: string | null } | undefined;
  let historyChange: { key: string; before: CodexSelectionHistory | null; after: CodexSelectionHistory | null } | undefined;
  if (isOpenCodeTool(tool)) {
    const errors: ParseError[] = [];
    const current = original ? parseJsonc(original, errors, { allowTrailingComma: true }) : {};
    if (errors.length || !current || typeof current !== 'object' || Array.isArray(current)) throw new Error('OpenCode 配置格式有误，未修改原文件。');
    if (current.provider !== undefined && (!current.provider || typeof current.provider !== 'object' || Array.isArray(current.provider))) throw new Error('OpenCode provider 配置格式有误。');
    for (const field of ['enabled_providers', 'disabled_providers'] as const) {
      if (current[field] !== undefined && (!Array.isArray(current[field]) || current[field].some((id: unknown) => typeof id !== 'string'))) throw new Error(`OpenCode ${field} 必须是供应商 ID 字符串数组，未修改原文件。`);
    }
    if (current.providers !== undefined && (!current.providers || typeof current.providers !== 'object' || Array.isArray(current.providers))) throw new Error('OpenCode providers 配置格式有误，未修改原文件。');
    const addition = JSON.parse(config.content);
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
    output = original ?? '{}';
    // Legacy entries otherwise shadow or reappear after deselection. Remove only
    // owned IDs in both schemas, never rewrite an unrelated provider.
    for (const field of ['provider', 'providers']) {
      for (const id of Object.keys(current[field] ?? {}).filter(ownsOpenCodeProvider)) {
        output = editJsonc(output, modify(output, [field, id], undefined, options));
      }
    }
    for (const [id, provider] of Object.entries(addition.providers)) output = editJsonc(output, modify(output, ['providers', id], provider, options));
    for (const path of staleOpenCodePaths(current, addition.providers)) {
      if (path[0] !== 'model' || !addition.model) output = editJsonc(output, modify(output, path, undefined, options));
    }
    if (addition.model) output = editJsonc(output, modify(output, ['model'], addition.model, options));
    // No allowlist means all non-disabled providers. Never narrow this to only
    // ModelDock, or leave an empty allowlist hiding every model in the picker.
    const selectedProviderIds = Object.keys(addition.providers);
    if (current.enabled_providers !== undefined) {
      const enabled = [...new Set([...current.enabled_providers.filter((id: string) => !ownsOpenCodeProvider(id)), ...selectedProviderIds])];
      const next = enabled.length ? enabled : undefined;
      if (JSON.stringify(next) !== JSON.stringify(current.enabled_providers)) output = editJsonc(output, modify(output, ['enabled_providers'], next, options));
    }
    if (current.disabled_providers !== undefined) {
      const disabled = current.disabled_providers.filter((id: string) => !ownsOpenCodeProvider(id) || !selectedProviderIds.includes(id));
      if (disabled.length !== current.disabled_providers.length) output = editJsonc(output, modify(output, ['disabled_providers'], disabled, options));
    }
  } else if (tool === 'vscode') {
    const parseErrors: ParseError[] = [];
    const rows = original ? parseJsonc(original, parseErrors, { allowTrailingComma: true }) : [];
    if (parseErrors.length) throw new Error('VS Code 模型文件格式有误，未修改原文件。');
    if (!Array.isArray(rows)) throw new Error('VS Code 模型文件不是数组，未修改原文件。');
    output = original ?? '[]';
    const options = { formattingOptions: { insertSpaces: true, tabSize: 2 } };
    const scope = store.listBindings().find(binding => binding.id === 'vscode')?.vscodeSyncScope ?? 'managed';
    for (let index = rows.length - 1; index >= 0; index--) {
      if (scope === 'selected' ? rows[index]?.vendor === 'customendpoint' : ownsVsCodeProvider(rows[index])) output = editJsonc(output, modify(output, [index], undefined, options));
    }
    const remaining = parseJsonc(output) as unknown[];
    const additions = JSON.parse(config.content) as unknown[];
    additions.forEach((row, index) => { output = editJsonc(output, modify(output, [remaining.length + index], row, { ...options, isArrayInsertion: true })); });
  } else {
    let existing: Record<string, any>;
    try { existing = original ? parseToml(original) : {}; }
    catch { throw new Error('Codex 配置格式有误，未修改原文件。'); }
    const addition = parseToml(config.content);
    const providers = (existing.model_providers ?? {}) as Record<string, unknown>;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) throw new Error('Codex 供应商配置格式有误，未修改原文件。');
    const newProviders = addition.model_providers as Record<string, unknown>;
    const selectedModels = selected(store, 'codex', true);
    const models = connectionGroups(store, 'codex', selectedModels.binding, false).flatMap(group => group.models).filter(model => model.wireApi === 'responses');
    const catalogPath = join(dirname(target), 'modeldock-models.json');
    const history = readCodexHistory(store, target);
    if (!models.length) {
      const next = { ...existing }, remainingProviders = { ...providers };
      delete remainingProviders.modeldock;
      if (Object.keys(remainingProviders).length) next.model_providers = remainingProviders; else delete next.model_providers;
      if (existing.model_provider === 'modeldock') {
        for (const field of ['model', 'model_provider'] as const) {
          if (history?.fields[field] !== undefined) next[field] = history.fields[field]; else delete next[field];
        }
      }
      if (existing.model_catalog_json === catalogPath) {
        if (history?.fields.model_catalog_json !== undefined) next.model_catalog_json = history.fields.model_catalog_json; else delete next.model_catalog_json;
      }
      const catalogOriginal = existsSync(catalogPath) ? readFileSync(catalogPath, 'utf8') : null;
      if (catalogOriginal !== null && ownsCodexCatalog(catalogOriginal) && next.model_catalog_json !== catalogPath) companion = { path: catalogPath, original: catalogOriginal, content: null };
      if (store.getManagedState && store.setManagedState) historyChange = { key: codexHistoryKey(target), before: history, after: null };
      output = stringifyToml(next as Parameters<typeof stringifyToml>[0]);
    } else {
    if (existing.model_provider !== 'modeldock' && store.getManagedState && store.setManagedState) historyChange = {
      key: codexHistoryKey(target), before: history, after: { version: 1, target, fields: selectionFieldsFrom(existing) },
    };
    const catalog = { models: models.map(m => ({ slug: m.alias, display_name: m.displayName, description: `ModelDock · ${m.upstreamId}`,
      ...(m.contextWindow > 0 ? { context_window: m.contextWindow } : {}), supports_parallel_tool_calls: m.tools, input_modalities: m.vision ? ['text', 'image'] : ['text'],
      supported_reasoning_levels: (m.reasoningEfforts ?? []).map(level => ({ effort: level, description: CODEX_REASONING_DESCRIPTIONS[level] })), default_reasoning_level: m.defaultReasoningEffort ?? null, visibility: 'list', supported_in_api: true, priority: 100,
      shell_type: 'unified_exec', support_verbosity: false, supports_reasoning_summaries: false,
      truncation_policy: { mode: 'tokens', limit: 10000 }, experimental_supported_tools: [],
      base_instructions: 'You are a coding assistant. Follow the user’s instructions and use the available tools to complete their task.',
    })) };
    companion = { path: catalogPath, content: JSON.stringify(catalog, null, 2),
      original: existsSync(catalogPath) ? readFileSync(catalogPath, 'utf8') : null };
    if (companion.original !== null && !ownsCodexCatalog(companion.original)) throw new Error('同名 Codex 模型目录并非由 ModelDock 管理，已停止同步。');
    output = stringifyToml({ ...existing, ...addition, model_providers: { ...providers, ...newProviders }, model_catalog_json: catalogPath } as Parameters<typeof stringifyToml>[0]);
    }
  }
  if (tool === 'vscode' || isOpenCodeTool(tool)) {
    const errors: ParseError[] = [];
    parseJsonc(output, errors, { allowTrailingComma: true });
    if (errors.length) throw new Error('配置合并未生成有效的 JSONC，未修改原文件。');
  }
  if (vscodeHistory) return applyVsCodeFiles(vscodeHistory, appData, original, output);
  if (tool === 'vscode') return writeVsCodeModelFile(store, target, original, output);
  if (isOpenCodeTool(tool)) {
    if (original === output) return target;
    const unchanged = () => original === null ? !existsSync(target) : existsSync(target) && readFileSync(target, 'utf8') === original;
    if (original !== null) replacePrivateFile(join(backups, `${tool}-${Date.now()}-${randomUUID()}.bak`), original);
    if (!unchanged()) throw new Error('配置刚被其他程序修改，请重新预览后再应用。');
    replacePrivateFile(target, output);
    return target;
  }
  // Codex TOML can contain a bearer token. Protect both the backup and the
  // replacement before writing any bytes, using exclusive random temp names.
  const stamp = Date.now() + '-' + randomUUID();
  if (original !== null && output !== original) replacePrivateFile(join(backups, 'codex-' + stamp + '.bak'), original);
  if (companion?.original != null && companion.original !== companion.content) {
    replacePrivateFile(join(backups, 'codex-models-' + stamp + '.bak'), companion.original);
  }
  const unchanged = (path: string, before: string | null) => before === null ? !existsSync(path) : existsSync(path) && readFileSync(path, 'utf8') === before;
  const conflict = () => new Error('配置刚被其他程序修改，请重新预览后再应用。');
  if (!unchanged(target, original) || (companion && !unchanged(companion.path, companion.original))) throw conflict();
  let companionWritten = false, historyWritten = false;
  try {
    if (historyChange) { store.setManagedState!(historyChange.key, historyChange.after); historyWritten = true; }
    if (companion && companion.content !== companion.original) {
      if (!unchanged(companion.path, companion.original)) throw conflict();
      replacePrivateFile(companion.path, companion.content);
      companionWritten = true;
    }
    if (!unchanged(target, original)) throw conflict();
    if (output !== original) replacePrivateFile(target, output);
  } catch (error) {
    try {
      if (companion && companionWritten) {
        if (!unchanged(companion.path, companion.content)) throw conflict();
        replacePrivateFile(companion.path, companion.original);
      }
    } finally {
      if (historyChange && historyWritten) store.setManagedState!(historyChange.key, historyChange.before);
    }
    throw error;
  }
  return target;
}

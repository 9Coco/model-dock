import { ProviderIcon } from './ProviderIcon';
import { ModelListViewport } from './ModelListViewport';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import {
  Activity, ArrowDownToLine, ArrowRight, ArrowUpRight, Box, Check,
  CheckCheck, ChevronDown, CircleHelp, Copy, Download,
  FileCode2, FolderOpen, KeyRound, Layers3,
  Pencil, Plug2, Plus, Power, RefreshCw, RotateCcw, Search,
  Eye, Settings2, Sparkles, Terminal, Trash2, Unplug, X, Zap,
} from './MaterialIcon';
import type {
  ConfigPreview, ConnectionResult, Model, ModelInput,
  Provider, ProviderInput, ProviderPresetId, ReasoningEffort, Snapshot, ToolBinding, ToolId,
} from '../shared/types';
import { REASONING_EFFORTS } from '../shared/types';
import { lookupModelMetadata, lookupModelReasoningDefaults } from '../shared/model-metadata';
import { applyOfficialModelParameters, autoFillModelDraft, freshModelDraft, officialModelParameterFields, reasoningSelectionPatch, withReasoningWireApi, type ModelDraftParameterField } from '../shared/model-draft';
import { openCodeApiBase, providerPresets, presetById } from '../shared/presets';
import { resolveBindingModels } from '../shared/bindings';
import { isSingleEntryTool, nativeDirectBaseUrl } from '../shared/single-entry';
import { nativeClaudeBaseUrl } from '../shared/claude';
import { activeToolIds, isActiveToolId } from '../shared/tool-categories';
import { canStartToolSync, ToolAutoSync, type ToolAutoSyncOptions, type ToolAutoSyncState } from './tool-auto-sync';
import type { ToolSyncUndoStatus } from '../shared/tool-sync-types';
import { Toggle, Modal, EmptyState, BusyIcon } from './components';
import { ToolNavigation } from './ToolNavigation';
import { ProviderNavigation } from './ProviderNavigation';
import { ResizableSidebar } from './ResizableSidebar';
import { CopyValue, SecretField } from './ConnectionFields';
import { SettingsPanel } from './SettingsPanel';
import { applyTheme } from './theme';
import { ToolIcon } from './ToolIcon';
import type { AppSettings, SettingsSnapshot } from '../shared/settings-types';
import { ModelDiscovery } from './ModelDiscovery';
import { ModelParameters } from './ModelParameters';
import { ProviderDuplicates } from './ProviderDuplicates';
import type { DiscoveryResult } from '../shared/catalog-types';
import { providerIdentity } from '../shared/provider-duplicates';
import { modelDisplayLabel, modelLocalAlias, suggestModelAlias } from '../shared/model-names';
import { firstConnectionModel } from '../shared/connection-types';
import { useContextMenu, type ContextMenuItem } from './ContextMenu';

const DiagnosticsPanel = lazy(() => import('./DiagnosticsPanel').then(module => ({ default: module.DiagnosticsPanel })));

type Page = 'providers' | 'tools' | 'diagnostics' | 'settings';
type Toast = { id: number; message: string; tone: 'success' | 'error' | 'info' };
type ProviderDraft = ProviderInput & { apiKey: string; note: string };
type ModelDraft = ModelInput;
type ToolDelivery = { signature: string; kind: 'applied' | 'exported' | 'undone'; location: string; providerIds: string[] };
const pageMeta: Record<Page, string> = {
  providers: '供应商管理', tools: '工具接入', diagnostics: '诊断日志', settings: '设置',
};
const toolInfo: Record<ToolId, { name: string; subtitle: string; instruction: string }> = {
  codex: { name: 'Codex', subtitle: '桌面 / CLI / IDE', instruction: 'Codex 仅使用 Responses 模型。同步后重新打开 Codex，在新会话中选择模型。' },
  'claude-code': { name: 'Claude Code', subtitle: '终端 · TUI', instruction: '使用兼容 Anthropic Messages 的接口和同一把 API Key。同步后重启 Claude Code，在 /model 中切换模型。' },
  junie: { name: 'Junie', subtitle: '终端 / IDE ACP', instruction: '所选模型会分别保存为 Junie 自定义模型，可在 /model 中切换。' },
  copilot: { name: 'GitHub Copilot', subtitle: '独立桌面应用', instruction: '请先打开 Copilot app。同步后在应用的模型选择器里选择导入的模型。' },
  'copilot-cli': { name: 'Copilot CLI', subtitle: 'GitHub Copilot · TUI', instruction: 'Copilot CLI 独立于 Copilot app，无需打开桌面应用。' },
  vscode: { name: 'VS Code', subtitle: 'GitHub Copilot 扩展', instruction: '同步后在 VS Code 的模型选择器中选择模型。已打开的聊天会保留当前模型。' },
  opencode: { name: 'OpenCode TUI', subtitle: '终端客户端', instruction: '使用启动 ModelDock 时的 OPENCODE_CONFIG 和 OPENCODE_CONFIG_DIR 设置。' },
  'opencode-desktop': { name: 'OpenCode Desktop', subtitle: '桌面客户端', instruction: '同步到本机默认服务的全局配置。远程服务或 WSL 服务需要在对应环境单独配置。' },
};
const canDiscover = (provider: Provider) => !!provider.baseUrl && (provider.hasSecret || !!openCodeApiBase(provider));
const isOpenCode = (tool: ToolId) => tool === 'opencode' || tool === 'opencode-desktop';
function restoreInfo(tool: ToolId) {
  const name = toolInfo[tool].name;
  if (isOpenCode(tool) || tool === 'copilot' || tool === 'vscode') return {
    label: '清理 ModelDock 配置', actionLabel: '确认清理',
    title: `清理 ${name} 的 ModelDock 配置？`,
    description: '将移除 ModelDock 管理的模型来源，保留其他自定义来源和设置。' +
      (isOpenCode(tool) ? '如果 TUI 与 Desktop 共用配置文件，清理会同时影响两端。' : ''),
    completed: '已清理 ModelDock 配置',
  };
  if (tool === 'junie' || tool === 'copilot-cli') return {
    label: '还原同步前设置', actionLabel: '确认还原',
    title: `还原 ${name} 同步前设置？`,
    description: tool === 'junie'
      ? '将恢复 Junie 同步前的默认选择，移除 ModelDock 管理的自定义模型与 IDE ACP 入口，保留内置 Junie 的账号和设置。'
      : '将移除 ModelDock 管理的 Copilot CLI 模型来源并恢复同步前的默认选择。保留 GitHub 内置模型、其他自定义来源和桌面版配置。',
    completed: '已恢复同步前的设置',
  };
  return {
    label: '还原官方配置', actionLabel: '确认还原',
    title: `还原 ${name} 官方配置？`,
    description: tool === 'codex' ? '将切回 Codex 官方 OpenAI / ChatGPT 模型入口，关闭自定义模型连接。'
      : `将清理 ${name} 的自定义模型来源并恢复官方模型入口。`,
    completed: '已还原官方配置',
  };
}
const emptySnapshot: Snapshot = { providers: [], models: [], bindings: [], dataDir: '', version: '' };
const freshProvider = (presetId: ProviderPresetId = 'openai'): ProviderDraft => {
  const preset = presetById(presetId)!;
  return {
    name: preset.id === 'custom' ? '' : preset.name, kind: preset.kind, presetId: preset.id,
    baseUrl: preset.baseUrl, apiKey: '', enabled: true, note: '', messagesAuth: preset.id === 'anthropic' ? 'api-key' : 'bearer',
  };
};
const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const number = (value: number) => new Intl.NumberFormat('zh-CN').format(value);
const contextLabel = (value: number) => value === 0 ? '未设置' : value >= 1000000 ? `${(value / 1000000).toFixed(value % 1000000 ? 1 : 0)}M` : `${Math.round(value / 1000)}K`;
const protocolLabel = (model: Model) => model.wireApi === 'messages' ? 'Messages' : model.wireApi === 'responses' ? 'Responses' : 'Chat Completions';
const reasoningEffortLabels: Record<ReasoningEffort, string> = { none: '无', minimal: '最小', low: '低', medium: '中', high: '高', xhigh: '超高', max: '最大' };
const testModelStorageKey = 'modeldock.connection-test-models';
function savedTestModelIds(): Record<string, string> {
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(testModelStorageKey) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
  } catch { return {}; }
}

export default function App({ initialSettings }: { initialSettings?: SettingsSnapshot }) {
  const bridge = typeof window !== 'undefined' ? window.modelDock : undefined;
  const [preferences, setPreferences] = useState<SettingsSnapshot | null>(initialSettings ?? null);
  const [page, setPage] = useState<Page>('providers');
  const [selectedTool, setSelectedTool] = useState<ToolId>('codex');
  const [selectedProviderId, setSelectedProviderId] = useState<string | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [loadError, setLoadError] = useState('');
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const pendingActions = useRef(new Set<string>());
  const testRevisions = useRef<Record<string, number>>({});
  const snapshotRevision = useRef(0);
  const [secretVisibilityRevision, setSecretVisibilityRevision] = useState(0);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [search, setSearch] = useState('');
  const [providerDraft, setProviderDraft] = useState<ProviderDraft | null>(null);
  const [draftKeyVisible, setDraftKeyVisible] = useState(false);
  useEffect(() => { setDraftKeyVisible(false); }, [providerDraft?.id, !!providerDraft]);
  const [modelDraft, setModelDraft] = useState<ModelDraft | null>(null);
  const modelTouchedParameters = useRef(new Set<ModelDraftParameterField>());
  const [modelOfficialParametersApplied, setModelOfficialParametersApplied] = useState(false);
  const [parameterProvider, setParameterProvider] = useState<Provider | null>(null);
  const [modelDiscovery, setModelDiscovery] = useState<{ provider: Provider; initialResult?: DiscoveryResult } | null>(null);
  const [showProviderDuplicates, setShowProviderDuplicates] = useState(false);
  const [pendingBindings, setPendingBindings] = useState<Partial<Record<ToolId, ToolBinding>>>({});
  const [toolDeliveries, setToolDeliveries] = useState<Partial<Record<ToolId, ToolDelivery>>>({});
  const [toolSyncErrors, setToolSyncErrors] = useState<Partial<Record<ToolId, string>>>({});
  const toolAuto = useRef<ToolAutoSync | null>(null);
  const toolAutoOptions = useRef<ToolAutoSyncOptions | null>(null);
  const [toolAutoStates, setToolAutoStates] = useState<Partial<Record<ToolId, ToolAutoSyncState>>>({});
  const [toolUndoStatuses, setToolUndoStatuses] = useState<Partial<Record<ToolId, ToolSyncUndoStatus>>>({});
  const [toolRestoreLocations, setToolRestoreLocations] = useState<Partial<Record<ToolId, string>>>({});
  const [preview, setPreview] = useState<{ tool: ToolId; data: ConfigPreview } | null>(null);
  const [tests, setTests] = useState<Record<string, ConnectionResult>>({});
  const [testModelIds, setTestModelIds] = useState(savedTestModelIds);
  const [runningTestModels, setRunningTestModels] = useState<Record<string, Model>>({});
  useEffect(() => {
    try { window.localStorage.setItem(testModelStorageKey, JSON.stringify(testModelIds)); }
    catch { /* The current selection remains usable when browser storage is unavailable. */ }
  }, [testModelIds]);
  const [confirm, setConfirm] = useState<{ title: string; description: string; action: () => Promise<void>; actionKey?: string; actionLabel?: string; kind?: 'scope' | 'restore' } | null>(null);
  const data = snapshot ?? emptySnapshot;
  const isConnected = !!bridge && !!snapshot && !loadError;
  const bindingFor = (id: ToolId): ToolBinding => pendingBindings[id] ?? data.bindings.find(binding => binding.id === id) ?? ({ id, name: toolInfo[id].name, enabled: false, mode: 'direct', providerIds: [], modelIds: [], defaultModelId: '', note: '', ...(id === 'claude-code' ? { claudeDisableTelemetry: true } : {}) });
  const sourceIdsFor = (binding: ToolBinding) => binding.providerIds ?? [...new Set(data.models.filter(model => binding.modelIds.includes(model.id)).map(model => model.providerId))];
  const canClearSources = (binding: ToolBinding) => !sourceIdsFor(binding).length || binding.modelSelection === 'selected' && !binding.modelIds.length;
  const toolModels = (binding: ToolBinding) => resolveBindingModels(binding, data.models, data.providers);
  const providerToolModels = (provider: Provider, tool: ToolId) => toolModels({
    ...bindingFor(tool), enabled: true, mode: 'direct', providerIds: [provider.id], modelSelection: 'all', modelIds: [],
  });
  const providerUnavailableReason = (provider: Provider, tool: ToolId) => {
    if (!provider.enabled) return '供应商已停用';
    if (!provider.hasSecret) return '请先配置 API Key';
    if (!provider.baseUrl && !(tool === 'claude-code' && nativeClaudeBaseUrl(provider))) return '请先填写服务地址';
    if (!data.models.some(model => model.providerId === provider.id && model.enabled)) return '请先添加并启用模型';
    if (providerToolModels(provider, tool).length) return '';
    if (tool === 'codex') return 'Codex 需要 Responses 模型';
    if (tool === 'claude-code') return '请配置 Anthropic Messages 接口或添加 Messages 模型';
    return '没有兼容此工具的模型';
  };
  const toolSignature = (binding: ToolBinding) => JSON.stringify({ binding: Object.fromEntries(Object.entries(binding).sort(([left], [right]) => left.localeCompare(right))), models: toolModels(binding), providers: data.providers.filter(provider => sourceIdsFor(binding).includes(provider.id)) });
  const toolOperationPending = (id: ToolId, editingProviders = false) => [...pendingActions.current].some(key => {
    if (editingProviders && id === 'copilot' && key === 'apply-tool-copilot') return false;
    return /^(delete$|apply-tool-|restore-tool-|undo-tool-)/.test(key) || [`tool-binding-${id}`, `export-tool-${id}`, `preview-${id}`].includes(key);
  });
  const anyToolOperationPending = () => !!toolAuto.current?.pending().length || [...pendingActions.current].some(key => /^(tool-binding-|apply-tool-|export-tool-|preview-|restore-tool-|undo-tool-)/.test(key));
  const addModel = (providerId: string) => {
    setModelOfficialParametersApplied(false);
    modelTouchedParameters.current.clear();
    setModelDraft(freshModelDraft(providerId, presetById(data.providers.find(provider => provider.id === providerId)?.presetId)?.defaultWireApi ?? 'responses'));
  };
  const editModel = (model: Model) => {
    setModelOfficialParametersApplied(false);
    modelTouchedParameters.current.clear();
    setModelDraft({ ...model, alias: modelLocalAlias(model) });
  };
  // 修改点：新模型只补未手改的参数；已有模型必须点击“应用维护参数”。
  const updateModelIdentity = (changes: Partial<ModelDraft>) => {
    setModelOfficialParametersApplied(false);
    setModelDraft(previous => {
      if (!previous) return previous;
      const merged = { ...previous, ...changes };
      const provider = data.providers.find(item => item.id === merged.providerId);
      const wireApi = changes.wireApi;
      const next = wireApi ? withReasoningWireApi(merged, wireApi) : merged;
      return autoFillModelDraft(next, lookupModelMetadata(next.upstreamId, provider, next.wireApi), modelTouchedParameters.current, lookupModelReasoningDefaults(next.upstreamId, provider, next.wireApi));
    });
  };
  const updateModelParameters = (changes: Partial<ModelDraft>, fields: readonly ModelDraftParameterField[]) => {
    setModelOfficialParametersApplied(false);
    fields.forEach(field => modelTouchedParameters.current.add(field));
    setModelDraft(previous => previous ? { ...previous, ...changes } : previous);
  };
  const modelLabel = (model: Model) => modelDisplayLabel(model, data.providers.find(provider => provider.id === model.providerId));
  const notify = useCallback((message: string, tone: Toast['tone'] = 'success') => {
    const id = Date.now() + Math.random();
    setToasts(previous => [...previous.slice(-3), { id, message, tone }]);
    window.setTimeout(() => setToasts(previous => previous.filter(item => item.id !== id)), 6500);
  }, []);
  const contextMenu = useContextMenu({ onError: error => notify(errorText(error), 'error') });
  const contextDataVersion = useMemo(() => JSON.stringify([data.providers, data.models, data.bindings]), [data.providers, data.models, data.bindings]);
  useEffect(() => { contextMenu.close(); }, [page, selectedTool, selectedProviderId, providerDraft, modelDraft, modelDiscovery, preview, confirm, busy, contextDataVersion, contextMenu.close]);
  useEffect(() => {
    if (!initialSettings && bridge?.getSettings) void bridge.getSettings().then(setPreferences).catch(error => notify(errorText(error), 'error'));
    // 修改点：等待主题与 React 布局跨过首帧，再通知主进程显示窗口。
    let settledFrame = 0;
    const firstFrame = window.requestAnimationFrame(() => {
      settledFrame = window.requestAnimationFrame(() => { if (bridge?.rendererReady) void bridge.rendererReady(); });
    });
    return () => { window.cancelAnimationFrame(firstFrame); window.cancelAnimationFrame(settledFrame); };
  }, [bridge, notify]);
  useEffect(() => {
    const theme = preferences?.settings.theme ?? 'light';
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const update = () => applyTheme(theme);
    update();
    if (theme === 'system') media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [preferences?.settings.theme]);
  const savePreferences = async (patch: Partial<AppSettings>) => {
    if (!bridge?.saveSettings) throw new Error('桌面设置尚未连接，请退出旧版后打开新版程序。');
    setPreferences(await bridge.saveSettings(patch));
  };
  const refresh = useCallback(async () => {
    if (!bridge) return;
    const revision = ++snapshotRevision.current;
    try { const next = await bridge.snapshot(); if (revision === snapshotRevision.current) { setSnapshot(next); setLoadError(''); } }
    catch (error) { if (revision === snapshotRevision.current) setLoadError(errorText(error)); }
  }, [bridge]);
  const loadToolUndoStatus = useCallback(async (tool: ToolId) => {
    if (!isActiveToolId(tool) || !bridge?.toolSyncUndoStatus) return;
    try { const status = await bridge.toolSyncUndoStatus(tool); setToolUndoStatuses(previous => ({ ...previous, [tool]: status })); }
    catch { setToolUndoStatuses(previous => ({ ...previous, [tool]: { available: false, reason: '无法读取上次同步的撤销记录。' } })); }
  }, [bridge]);
  useEffect(() => { if (page === 'tools') void loadToolUndoStatus(selectedTool); }, [page, selectedTool, loadToolUndoStatus]);
  useEffect(() => { void refresh(); const timer = window.setInterval(() => void refresh(), 5000); return () => window.clearInterval(timer); }, [refresh]);
  const run = async (key: string, action: () => Promise<void>) => {
    if (!bridge) { notify('桌面桥未连接，请在 ModelDock 桌面应用中完成操作。', 'info'); return; }
    if (pendingActions.current.has(key)) return;
    pendingActions.current.add(key);
    setBusy(previous => ({ ...previous, [key]: true }));
    try { await action(); }
    catch (error) { notify(errorText(error), 'error'); }
    finally {
      pendingActions.current.delete(key); setBusy(previous => ({ ...previous, [key]: false }));
    }
  };
  const copy = async (text: string, message = '已复制') => {
    try {
      if (bridge) await bridge.copyText(text);
      else await navigator.clipboard.writeText(text);
      notify(message);
    } catch { notify('无法写入剪贴板，请稍后重试或选中文本手动复制。', 'error'); }
  };
  const navigate = (next: Page) => {
    setPage(next);
    setSearch('');
    setSelectedProviderId(null);
    if (next === 'settings' && bridge?.getSettings) void bridge.getSettings().then(setPreferences).catch(error => notify(errorText(error), 'error'));
  };
  const selectTool = (id: ToolId) => { if (!isActiveToolId(id)) return; navigate('tools'); setSelectedTool(id); };
  const selectProvider = (id: string) => { navigate('providers'); setSelectedProviderId(id); };
  useEffect(() => {
    if (snapshot && selectedProviderId && !snapshot.providers.some(provider => provider.id === selectedProviderId)) setSelectedProviderId(null);
  }, [snapshot, selectedProviderId]);
  const editProvider = (provider: Provider) => setProviderDraft({
    id: provider.id, name: provider.name, kind: provider.kind, presetId: provider.presetId ?? 'custom', baseUrl: provider.baseUrl,
    enabled: provider.enabled, note: provider.note, apiKey: '', messagesAuth: provider.messagesAuth ?? 'bearer', claudeBaseUrl: provider.claudeBaseUrl ?? '',
  });
  const saveProvider = async () => {
    if (!providerDraft) return;
    if (!providerDraft.name.trim()) { notify('请为供应商取一个名称。', 'error'); return; }
    await run('save-provider', async () => {
      const isNew = !providerDraft.id;
      const payload: ProviderInput = {
        ...providerDraft, name: providerDraft.name.trim(), baseUrl: providerDraft.baseUrl.trim(),
        apiKey: providerDraft.apiKey || undefined, claudeBaseUrl: providerDraft.claudeBaseUrl?.trim() ?? '',
      };
      const provider = await bridge!.saveProvider(payload);
      setSecretVisibilityRevision(value => value + 1);
      setToolDeliveries(previous => Object.fromEntries(Object.entries(previous).filter(([, delivery]) => !delivery?.providerIds.includes(provider.id))));
      testRevisions.current[provider.id] = (testRevisions.current[provider.id] ?? 0) + 1;
      setTests(previous => { const next = { ...previous }; delete next[provider.id]; return next; });
      setProviderDraft(null); await refresh();
      if (isNew) selectProvider(provider.id);
      notify(provider.baseUrl ? isNew ? 'API 供应商已保存。可获取模型列表或手动添加模型。' : '供应商已保存。地址或密钥变更后，请重新同步相关工具。' : '已保存草稿。补全地址并添加模型后即可测试连接。');
    });
  };
  const saveModel = async () => {
    if (!modelDraft) return;
    if (!modelDraft.providerId || !modelDraft.upstreamId.trim() || !modelDraft.alias.trim()) { notify('请选择供应商，并填写上游模型和模型简称。', 'error'); return; }
    if ([modelDraft.contextWindow, modelDraft.maxInputTokens ?? 0, modelDraft.maxOutputTokens ?? 0].some(value => !Number.isSafeInteger(value) || value < 0)) { notify('上下文、输入上限和输出预算需要是非负整数；0 表示未设置或自动。', 'error'); return; }
    if (modelDraft.contextWindow > 0 && ((modelDraft.maxInputTokens ?? 0) > modelDraft.contextWindow || (modelDraft.maxOutputTokens ?? 0) > modelDraft.contextWindow)) { notify('输入上限和输出预算不能超过上下文长度。', 'error'); return; }
    await run('save-model', async () => {
      await bridge!.saveModel({ ...modelDraft, thinking: modelDraft.thinking ?? !!modelDraft.reasoningEfforts?.length, reasoningEffortFormat: modelDraft.reasoningEfforts?.length ? modelDraft.wireApi : undefined, upstreamId: modelDraft.upstreamId.trim(), alias: modelDraft.alias.trim(), displayName: modelDraft.displayName.trim() || modelDraft.alias.trim() });
      setModelDraft(null); await refresh(); notify('模型参数已保存，请重新同步所用工具。');
    });
  };
  const toggleModel = async (model: Model, enabled: boolean) => run(`model-${model.id}`, async () => { await bridge!.saveModel({ ...model, enabled }); await refresh(); });
  const connectionTestModel = (providerId: string) => data.models.find(model => model.providerId === providerId && model.id === testModelIds[providerId]) ?? firstConnectionModel(providerId, data.models);
  const selectTestModel = (providerId: string, modelId: string) => {
    if (pendingActions.current.has(`test-${providerId}`) || !data.models.some(model => model.providerId === providerId && model.id === modelId)) return;
    setTestModelIds(previous => ({ ...previous, [providerId]: modelId }));
    setTests(previous => { const next = { ...previous }; delete next[providerId]; return next; });
  };
  const testProvider = async (provider: Provider, selectedModel?: Model) => {
    const model = selectedModel ?? connectionTestModel(provider.id);
    if (!model) { notify('此供应商还没有模型，请先添加模型后再测试连接。', 'info'); return; }
    await run(`test-${provider.id}`, async () => {
      const revision = (testRevisions.current[provider.id] ?? 0) + 1;
      testRevisions.current[provider.id] = revision;
      setRunningTestModels(previous => ({ ...previous, [provider.id]: model }));
      setTests(previous => { const next = { ...previous }; delete next[provider.id]; return next; });
      try {
        const result = await bridge!.testProvider(provider.id, { modelId: model.id });
        if (testRevisions.current[provider.id] === revision) setTests(previous => ({ ...previous, [provider.id]: result }));
      } finally {
        setRunningTestModels(previous => { const next = { ...previous }; delete next[provider.id]; return next; });
      }
    });
  };
  const persistInlineBinding = async (tool: ToolId, next: ToolBinding) => {
    setPendingBindings(previous => ({ ...previous, [tool]: next }));
    setToolRestoreLocations(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
    try {
      await bridge!.saveBinding(next);
      const saved = await bridge!.snapshot();
      next = saved.bindings.find(binding => binding.id === tool) ?? next;
      setSnapshot(saved);
      setPendingBindings(previous => ({ ...previous, [tool]: next }));
      setToolSyncErrors(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
      if (isActiveToolId(tool)) toolAuto.current?.request(tool, next);
      await refresh();
    } finally { setPendingBindings(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; }); }
  };
  const saveInlineBinding = async (tool: ToolId, providerIds: string[], requestedDefault?: string) => {
    if (toolOperationPending(tool, requestedDefault === undefined)) return;
    await run(`tool-binding-${tool}`, async () => {
      const current = bindingFor(tool);
      // 修改点：默认模型变化不改连接拓扑，也不扩大已保存的精确模型范围。
      if (requestedDefault !== undefined) {
        const models = toolModels({ ...current, enabled: true });
        await persistInlineBinding(tool, { ...current, enabled: models.length > 0, defaultModelId: models.some(model => model.id === requestedDefault) ? requestedDefault : models[0]?.id ?? '' });
        return;
      }
      const selectedProviders = [...new Set(providerIds)].filter(id => data.providers.some(provider => provider.id === id && (sourceIdsFor(current).includes(id) || !providerUnavailableReason(provider, tool))));
      const mode = 'direct';
      const singleSource = isSingleEntryTool(tool);
      const nextProviderIds = singleSource ? selectedProviders.slice(-1) : selectedProviders;
      const candidates = toolModels({ ...current, mode, enabled: true, providerIds: nextProviderIds, modelSelection: 'all', modelIds: [] });
      const previousModels = new Set(toolModels({ ...current, enabled: true }).map(model => model.id));
      const exactSelection = current.modelSelection === 'selected' || current.modelSelection !== 'all' && current.modelIds.length > 0;
      const draft: ToolBinding = { ...current, mode, providerIds: nextProviderIds, modelSelection: exactSelection ? 'selected' : 'all',
        modelIds: exactSelection ? candidates.filter(model => !sourceIdsFor(current).includes(model.providerId) || previousModels.has(model.id)).map(model => model.id) : [], enabled: true };
      const models = toolModels(draft);
      await persistInlineBinding(tool, { ...draft, enabled: models.length > 0, defaultModelId: models.some(model => model.id === current.defaultModelId) ? current.defaultModelId : models[0]?.id ?? '' });
    });
  };
  const saveToolModels = async (tool: ToolId, modelIds?: string[]) => {
    if (toolOperationPending(tool)) return;
    await run(`tool-binding-${tool}`, async () => {
      const current = bindingFor(tool);
      const candidates = toolModels({ ...current, enabled: true, modelSelection: 'all', modelIds: [] });
      const selected = candidates.filter(model => !modelIds || modelIds.includes(model.id)).map(model => model.id);
      await persistInlineBinding(tool, {
        ...current, mode: 'direct', modelSelection: modelIds ? 'selected' : 'all', modelIds: modelIds ? selected : [],
        enabled: selected.length > 0, defaultModelId: selected.includes(current.defaultModelId) ? current.defaultModelId : selected[0] ?? '',
      });
    });
  };
  const invalidateOpenCodeSibling = async (tool: ToolId, location: string) => {
    if (!isOpenCode(tool)) return;
    const sibling = tool === 'opencode' ? 'opencode-desktop' : 'opencode';
    setToolDeliveries(previous => { const next = { ...previous }; if (next[sibling]?.location === location) delete next[sibling]; return next; });
    setToolRestoreLocations(previous => { const next = { ...previous }; if (next[sibling] === location) delete next[sibling]; return next; });
    await loadToolUndoStatus(sibling);
  };
  const restoreOfficialConfig = (tool: ToolId) => {
    if (!isActiveToolId(tool) || toolOperationPending(tool)) return;
    const { title, description, completed, actionLabel } = restoreInfo(tool);
    setConfirm({ kind: 'restore', title, description: `${description} 需要修改的现有配置会先备份，账号登录、MCP、Skills、会话和其他设置保留。此工具在 ModelDock 中的供应商与模型选择会清空，全局供应商和模型保留。`, actionKey: `restore-tool-${tool}`, actionLabel, action: async () => {
      if (pendingActions.current.has('delete') || [`tool-binding-${tool}`, `apply-tool-${tool}`, `export-tool-${tool}`, `preview-${tool}`].some(key => pendingActions.current.has(key))) throw new Error('工具配置正在同步，请稍候再还原。');
      await toolAuto.current?.cancel(tool);
      const location = await bridge!.restoreOfficialConfig(tool);
      await invalidateOpenCodeSibling(tool, location);
      await loadToolUndoStatus(tool);
      setToolDeliveries(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
      setToolSyncErrors(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
      setToolRestoreLocations(previous => ({ ...previous, [tool]: location }));
      setPreview(previous => previous?.tool === tool ? null : previous);
      await refresh();
      notify(`${toolInfo[tool].name} ${completed}。`);
    } });
  };
  const changeSyncScope = (tool: 'vscode' | 'copilot', selected: boolean) => {
    if (toolOperationPending(tool)) return;
    const binding = bindingFor(tool);
    const actionKey = `tool-binding-${tool}`;
    const scope = selected ? 'selected' : 'managed';
    const action = () => persistInlineBinding(tool, tool === 'vscode'
      ? { ...binding, vscodeSyncScope: scope }
      : { ...binding, copilotSyncScope: scope });
    if (!selected) return void run(actionKey, action);
    const affected = tool === 'vscode' ? 'Custom Endpoint 来源' : '自定义模型来源';
    const impact = toolModels(binding).length
      ? `每次同步都会清理未选中的${affected}，包括在 ModelDock 之外添加的来源。`
      : `当前未选择可用模型，本次同步将清理全部${affected}，包括在 ModelDock 之外添加的来源。`;
    setConfirm({
      kind: 'scope', title: `${toolInfo[tool].name} 仅保留所选供应商？`,
      description: `${impact}内置模型不受影响。确认后将自动备份并同步，以后每次同步都按此范围执行，直到关闭此选项。`,
      actionKey, actionLabel: '确认开启并同步', action,
    });
  };
  const saveClaudePrivacy = async (claudeDisableTelemetry: boolean) => {
    if (toolOperationPending('claude-code')) return;
    // 修改点：隐私选项与来源选择使用同一显式保存、备份及同步流程。
    await run('tool-binding-claude-code', async () => { await persistInlineBinding('claude-code', { ...bindingFor('claude-code'), claudeDisableTelemetry }); });
  };
  const deleteProvider = (provider: Provider) => {
    if (pendingActions.current.has('delete') || anyToolOperationPending()) return;
    const affectedTools = data.bindings.filter(binding => sourceIdsFor(binding).includes(provider.id)).map(binding => binding.id);
    setConfirm({ title: `删除全局供应商「${provider.name}」？`, description: '此供应商及关联模型会从全部工具选择中移除。受影响的工具会同步更新配置并备份，其他供应商及模型保留。', action: async () => {
      if (anyToolOperationPending()) throw new Error('工具配置正在同步，请稍候再删除供应商。');
      await bridge!.deleteProvider(provider.id);
      setToolDeliveries(previous => Object.fromEntries(Object.entries(previous).filter(([, delivery]) => !delivery?.providerIds.includes(provider.id))));
      setToolSyncErrors(previous => { const next = { ...previous }; for (const tool of affectedTools) delete next[tool]; return next; });
      setTests(previous => { const next = { ...previous }; delete next[provider.id]; return next; });
      await refresh(); notify('全局供应商及关联模型已删除。', 'info');
    } });
  };
  const showPreview = (tool: ToolId) => {
    if (toolOperationPending(tool)) return;
    return run(`preview-${tool}`, async () => { await bindingForDelivery(tool); setPreview({ tool, data: await bridge!.previewConfig(tool) }); });
  };
  const bindingForDelivery = async (tool: ToolId) => {
    const binding = bindingFor(tool);
    if (!binding.enabled) return binding;
    const models = toolModels(binding);
    const next = { ...binding, defaultModelId: models.some(model => model.id === binding.defaultModelId) ? binding.defaultModelId : models[0]?.id ?? '' };
    if (next.defaultModelId !== binding.defaultModelId) {
      await bridge!.saveBinding(next);
      setSnapshot(previous => previous ? { ...previous, bindings: [...previous.bindings.filter(item => item.id !== tool), next] } : previous);
    }
    return next;
  };
  const syncToolConfig = async (tool: ToolId, binding: ToolBinding, automatic: boolean) => {
    setToolDeliveries(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
    setToolSyncErrors(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
    if (!toolModels(binding).length && !canClearSources(binding)) {
      setToolSyncErrors(previous => ({ ...previous, [tool]: tool !== 'codex' ? '选择已保存，但所选来源没有启用的兼容模型，本次没有更改外部配置。请添加兼容模型后重新同步。' : '选择已保存，但所选供应商没有可用于 Codex 的 Responses 模型，本次没有更改外部配置。请添加并启用 Responses 模型后重新同步。' }));
      return;
    }
    try {
      const signature = toolSignature(binding);
      const result = { location: await bridge!.applyConfig(tool) };
      await invalidateOpenCodeSibling(tool, result.location);
      setToolDeliveries(previous => ({ ...previous, [tool]: { ...result, signature, kind: 'applied', providerIds: sourceIdsFor(binding) } }));
      await loadToolUndoStatus(tool);
    } catch (error) {
      // 修改点：原生接口已给出具体错误，不能把权限、安装或钥匙串失败一律解释成应用未打开。
      const message = `选择已保存，${automatic ? '自动同步' : '同步'}未完成：${errorText(error)}`;
      setToolSyncErrors(previous => ({ ...previous, [tool]: message }));
      if (automatic) throw error;
      notify(message, 'error');
    }
  };
  const applyTool = async (tool: ToolId) => {
    if (!isActiveToolId(tool) || toolOperationPending(tool)) return;
    await run(`apply-tool-${tool}`, async () => {
      const binding = await bindingForDelivery(tool);
      await toolAuto.current?.flush(tool, binding);
      await refresh();
    });
  };
  const undoTool = async (tool: ToolId) => {
    if (!isActiveToolId(tool) || toolOperationPending(tool)) return;
    await run(`undo-tool-${tool}`, async () => {
      await toolAuto.current?.cancel(tool);
      const location = await bridge!.undoToolSync(tool);
      await invalidateOpenCodeSibling(tool, location);
      const next = await bridge!.snapshot();
      setSnapshot(next);
      const binding = next.bindings.find(item => item.id === tool)!;
      setToolDeliveries(previous => ({ ...previous, [tool]: { signature: toolSignature(binding), kind: 'undone', location, providerIds: sourceIdsFor(binding) } }));
      setToolSyncErrors(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
      setToolRestoreLocations(previous => { const remaining = { ...previous }; delete remaining[tool]; return remaining; });
      setPreview(previous => previous?.tool === tool ? null : previous);
      await loadToolUndoStatus(tool);
      notify(`${toolInfo[tool].name} 已撤销上次同步，恢复此前的配置和选择。`);
    });
  };
  toolAutoOptions.current = {
    signature: (_tool, binding) => toolSignature(binding),
    available: (tool, automatic) => canStartToolSync(tool, automatic, pendingActions.current),
    apply: async (tool, binding, automatic) => {
      const key = `apply-tool-${tool}`;
      if (automatic) {
        pendingActions.current.add(key); setBusy(previous => ({ ...previous, [key]: true }));
      }
      try { await syncToolConfig(tool, binding, automatic); await refresh(); }
      finally { if (automatic) { pendingActions.current.delete(key); setBusy(previous => ({ ...previous, [key]: false })); } }
    },
    state: (tool, state) => {
      setToolAutoStates(previous => { const next = { ...previous }; if (state) next[tool] = state; else delete next[tool]; return next; });
      if (state?.phase === 'error') { setToolSyncErrors(previous => ({ ...previous, [tool]: state.message })); notify(state.message, 'error'); }
    },
  };
  useEffect(() => {
    if (!bridge) return;
    const coordinator = new ToolAutoSync({
      signature: (tool, binding) => toolAutoOptions.current!.signature!(tool, binding),
      available: (tool, automatic) => toolAutoOptions.current!.available!(tool, automatic),
      apply: (tool, binding, automatic) => toolAutoOptions.current!.apply(tool, binding, automatic),
      state: (tool, state) => toolAutoOptions.current!.state?.(tool, state),
    });
    toolAuto.current = coordinator;
    return () => { coordinator.dispose(); if (toolAuto.current === coordinator) toolAuto.current = null; };
  }, [bridge]);
  const exportTool = async (tool: ToolId) => {
    if (toolOperationPending(tool)) return;
    await run(`export-tool-${tool}`, async () => {
      const binding = await bindingForDelivery(tool);
      const signature = toolSignature(binding);
      const location = await bridge!.exportConfig(tool);
      if (!location) return;
      setToolDeliveries(previous => ({ ...previous, [tool]: { signature, kind: 'exported', location, providerIds: sourceIdsFor(binding) } }));
      notify(`配置已导出到 ${location}。请妥善保管含有 API Key 的配置文件。`);
    });
  };
  const filteredProviders = data.providers.filter(provider => `${provider.name} ${provider.baseUrl}`.toLowerCase().includes(search.trim().toLowerCase()));
  const selectedProvider = data.providers.find(provider => provider.id === selectedProviderId);
  const currentSingleEntry = isSingleEntryTool(selectedTool);
  const currentToolAuto = toolAutoStates[selectedTool];
  const currentBinding = bindingFor(selectedTool);
  const currentSourceIds = sourceIdsFor(currentBinding);
  const currentModels = toolModels(currentBinding);
  const modelChoices = toolModels({ ...currentBinding, enabled: true, modelSelection: 'all', modelIds: [] });
  const currentModelIds = new Set(currentModels.map(model => model.id));
  const exactModelFilter = currentBinding.modelSelection === 'selected' || currentBinding.modelSelection !== 'all' && currentBinding.modelIds.length > 0;
  const currentDefault = currentModels.find(model => model.id === currentBinding.defaultModelId) ?? currentModels[0];
  const currentDelivery = toolDeliveries[selectedTool]?.signature === toolSignature(currentBinding) ? toolDeliveries[selectedTool] : undefined;
  const currentCleared = currentDelivery?.kind === 'applied' && !currentModels.length;
  const currentToolBusy = toolOperationPending(selectedTool);
  const providerSelectionBusy = toolOperationPending(selectedTool, true);
  const currentApplicationState = currentToolAuto?.phase === 'waiting' ? 'waiting' : currentToolAuto?.phase === 'applying' ? 'syncing' : currentRestoredState();
  function currentRestoredState() {
    return toolRestoreLocations[selectedTool] && !currentBinding.enabled && !currentSourceIds.length ? 'official' : currentDelivery?.kind === 'undone' ? 'undone' : currentCleared ? 'cleared' : currentDelivery?.kind === 'applied' ? 'synced' : toolSyncErrors[selectedTool] ? 'error' : 'saved';
  }
  const currentCanClear = canClearSources(currentBinding);
  const currentPreferenceLabel = selectedTool === 'vscode' || selectedTool === 'copilot' ? 'ModelDock 首选模型' : '默认模型';
  const currentRestored = !!toolRestoreLocations[selectedTool] && !currentBinding.enabled && !currentSourceIds.length;
  const currentOnlySelected = selectedTool === 'vscode' ? currentBinding.vscodeSyncScope === 'selected' : selectedTool === 'copilot' && currentBinding.copilotSyncScope === 'selected';
  const availableToolProviderIds = data.providers.filter(provider => !providerUnavailableReason(provider, selectedTool)).map(provider => provider.id);
  const currentDirectProvider = currentSingleEntry ? data.providers.find(provider => provider.id === currentSourceIds[0]) : undefined;
  const currentTargetUrl = currentDirectProvider ? nativeDirectBaseUrl(selectedTool, currentDirectProvider, modelChoices) : undefined;
  const detailTitle = page === 'tools' ? `${toolInfo[selectedTool].name} 接入配置` : page === 'providers' && selectedProvider ? selectedProvider.name : pageMeta[page];
  const currentRestore = restoreInfo(selectedTool);
  function deliveryLabel() {
    if (busy[`undo-tool-${selectedTool}`]) return '正在撤销上次同步';
    if (busy[`restore-tool-${selectedTool}`]) return '正在还原配置';
    if (busy[`tool-binding-${selectedTool}`]) return '正在保存选择';
    if (currentToolAuto?.phase === 'waiting') return '选择已保存，稍后自动同步';
    if (busy[`apply-tool-${selectedTool}`]) return '正在同步';
    if (toolSyncErrors[selectedTool]) return '选择已保存，同步未完成';
    if (currentRestored) return currentRestore.completed;
    if (currentDelivery?.kind === 'undone') return '已撤销上次同步';
    if (currentCleared) return '来源已清理';
    if (currentDelivery?.kind === 'applied') return '本次选择已同步';
    if (currentDelivery?.kind === 'exported') return '已导出配置';
    if (currentSourceIds.length && !currentModels.length) return '未选择可用模型';
    return currentSourceIds.length ? '已保存，可重新同步' : '未选择供应商';
  }
  const draftPreset = providerDraft ? presetById(providerDraft.presetId) : undefined;
  const duplicateProviderGroups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const provider of data.providers) {
      const identity = providerIdentity(provider); counts.set(identity, (counts.get(identity) ?? 0) + 1);
    }
    return [...counts.values()].filter(count => count > 1).length;
  }, [data.providers]);
  const draftExistingProviders = providerDraft && !providerDraft.id ? data.providers.filter(provider => providerIdentity(provider) === providerIdentity(providerDraft)) : [];
  const modelDraftProvider = modelDraft ? data.providers.find(provider => provider.id === modelDraft.providerId) : undefined;
  const modelDraftMetadata = modelDraft ? lookupModelMetadata(modelDraft.upstreamId, modelDraftProvider, modelDraft.wireApi) : undefined;
  const modelDraftReasoningMetadata = modelDraft ? lookupModelReasoningDefaults(modelDraft.upstreamId, modelDraftProvider, modelDraft.wireApi) : undefined;
  const modelDraftThinking = modelDraft?.thinking ?? !!modelDraft?.reasoningEfforts?.length;
  const applyOfficialParameters = () => {
    if (!modelDraft || (!modelDraftMetadata && !modelDraftReasoningMetadata)) return;
    officialModelParameterFields(modelDraftMetadata, modelDraftReasoningMetadata).forEach(field => modelTouchedParameters.current.delete(field));
    setModelDraft(applyOfficialModelParameters(modelDraft, modelDraftMetadata, modelDraftReasoningMetadata));
    setModelOfficialParametersApplied(true);
  };
  const modelRoutePreview = (() => {
    if (!modelDraft?.alias.trim() || !modelDraftProvider) return { alias: '', error: '' };
    try { return { alias: suggestModelAlias(modelDraft.providerId, modelDraft.alias, data.models, modelDraft.id), error: '' }; }
    catch (error) { return { alias: '', error: errorText(error) }; }
  })();
  const providerStatus = (provider: Provider) => !provider.enabled ? '已停用' : !provider.baseUrl ? '待填地址' : provider.authStatus === 'ready' ? '凭据已保存' : provider.authStatus === 'error' ? '需要检查' : '待填密钥';
  const deleteModel = (model: Model) => setConfirm({ title: `删除「${modelLabel(model)}」？`, description: '模型会从该供应商移除，使用它的工具配置需要重新保存。', action: async () => { await bridge!.deleteModel(model.id); await refresh(); notify('模型已删除。', 'info'); } });
  const providerMenu = (provider: Provider): ContextMenuItem[] => {
    const disabled = !bridge;
    const items: ContextMenuItem[] = [
      { id: 'provider-open', label: '打开供应商', icon: <ArrowRight size={15} />, onSelect: () => selectProvider(provider.id) },
      { id: 'provider-edit', label: '编辑供应商', icon: <Pencil size={15} />, disabled, onSelect: () => editProvider(provider) },
      { id: 'provider-discover', label: '获取模型列表', icon: <Download size={15} />, disabled: disabled || !canDiscover(provider), onSelect: () => setModelDiscovery({ provider }) },
      { id: 'provider-add-model', label: '手动添加模型', icon: <Plus size={15} />, disabled, onSelect: () => addModel(provider.id) },
      { id: 'provider-test', label: '测试连接', icon: <Activity size={15} />, disabled: disabled || !!busy[`test-${provider.id}`] || !connectionTestModel(provider.id), onSelect: () => testProvider(provider) },
      { id: 'provider-copy-separator', separator: true },
      { id: 'provider-copy-url', label: '复制服务地址', icon: <Copy size={15} />, disabled: !provider.baseUrl, onSelect: () => copy(provider.baseUrl, '服务地址已复制。') },
      { id: 'provider-copy-key', label: '复制 API Key', icon: <KeyRound size={15} />, disabled: disabled || !provider.hasSecret,
        onSelect: () => run('copy-provider-key', async () => { await bridge!.copyProviderKey(provider.id); notify('API Key 已复制。'); }) },
    ];
    items.push({ id: 'provider-delete-separator', separator: true }, { id: 'provider-delete', label: '删除供应商…', icon: <Trash2 size={15} />, danger: true,
      disabled: disabled || !!busy.delete || anyToolOperationPending(), onSelect: () => deleteProvider(provider) });
    return items;
  };
  const modelMenu = (model: Model): ContextMenuItem[] => {
    const provider = data.providers.find(item => item.id === model.providerId);
    const disabled = !bridge;
    const items: ContextMenuItem[] = [
      { id: 'model-copy-id', label: '复制上游模型 ID', icon: <Copy size={15} />, onSelect: () => copy(model.upstreamId, '模型 ID 已复制。') },
      { id: 'model-copy-alias', label: '复制本地模型名称', icon: <Copy size={15} />, onSelect: () => copy(modelLocalAlias(model), '本地模型名称已复制。') },
      { id: 'model-edit-separator', separator: true },
      { id: 'model-edit', label: '编辑模型', icon: <Pencil size={15} />, disabled, onSelect: () => editModel(model) },
      { id: 'model-test', label: '测试此模型', icon: <Activity size={15} />, disabled: disabled || !provider?.hasSecret || !provider.baseUrl || !!busy[`test-${model.providerId}`], onSelect: () => provider ? testProvider(provider, model) : undefined },
      { id: 'model-toggle', label: model.enabled ? '停用模型' : '启用模型', icon: <Power size={15} />, disabled: disabled || !!busy[`model-${model.id}`], onSelect: () => toggleModel(model, !model.enabled) },
    ];
    if (page === 'tools' && currentModels.some(item => item.id === model.id)) items.push({ id: 'model-default', label: '设为本工具默认模型', icon: <Check size={15} />, disabled: disabled || currentToolBusy || currentDefault?.id === model.id,
      onSelect: () => saveInlineBinding(selectedTool, currentSourceIds, model.id) });
    items.push({ id: 'model-delete-separator', separator: true }, { id: 'model-delete', label: '删除模型…', icon: <Trash2 size={15} />, danger: true,
      disabled: disabled || !!busy.delete || anyToolOperationPending(), onSelect: () => deleteModel(model) });
    return items;
  };
  const toolMenu = (tool: ToolId): ContextMenuItem[] => {
    const pending = !bridge || toolOperationPending(tool);
    const binding = bindingFor(tool), models = toolModels(binding);
    const canClear = canClearSources(binding);
    const items: ContextMenuItem[] = [
      { id: 'tool-open', label: '打开工具配置', icon: <ArrowRight size={15} />, onSelect: () => selectTool(tool) },
      { id: 'tool-preview', label: '预览配置', icon: <FileCode2 size={15} />, disabled: pending || !models.length && !canClear, onSelect: () => showPreview(tool) },
      { id: 'tool-export', label: '导出配置', icon: <Download size={15} />, disabled: pending || !models.length && !canClear, onSelect: () => exportTool(tool) },
      { id: 'tool-copy-key', label: '复制连接密钥', icon: <KeyRound size={15} />, disabled: pending || !binding.enabled || !models.length || sourceIdsFor(binding).length !== 1,
        onSelect: () => run('copy-tool-key', async () => { await bridge!.copyConnectionKey(tool); notify('连接密钥已复制。'); }) },
    ];
    items.push({ id: 'tool-sync-separator', separator: true }, { id: 'tool-apply', label: '重新同步配置', icon: <RefreshCw size={15} />, disabled: pending || !models.length && !canClear, onSelect: () => applyTool(tool) });
    items.push({ id: 'tool-undo', label: '撤销上次同步', icon: <RotateCcw size={15} />, disabled: pending || !toolUndoStatuses[tool]?.available, onSelect: () => undoTool(tool) });
    items.push({ id: 'tool-restore', label: `${restoreInfo(tool).label}…`, icon: <RotateCcw size={15} />, disabled: pending, onSelect: () => restoreOfficialConfig(tool) });
    return items;
  };
  const pageMenu = (): ContextMenuItem[] => [
    { id: 'page-refresh', label: '刷新', icon: <RefreshCw size={15} />, disabled: !bridge, onSelect: () => run('refresh', refresh) },
    { id: 'page-add-api', label: '添加 API 供应商', icon: <Plus size={15} />, onSelect: () => setProviderDraft(freshProvider()) },
    { id: 'page-settings', label: '打开设置', icon: <Settings2 size={15} />, onSelect: () => navigate('settings') },
    { id: 'page-open-data', label: '打开数据目录', icon: <FolderOpen size={15} />, disabled: !bridge, onSelect: () => run('open-dir', () => bridge!.openDataDir()) },
  ];
  const handleContextMenu = (event: ReactMouseEvent<HTMLElement>) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('[data-context-menu]')) return;
    // The native edit menu owns text inputs and actual selected text. Modals keep
    // their own controls; opening a menu never navigates or invokes an operation.
    if (target.closest('input,textarea,select,[contenteditable]:not([contenteditable="false"])') || window.getSelection()?.toString()) { contextMenu.close(); return; }
    const link = target.closest<HTMLAnchorElement>('a[href]');
    if (link && /^https?:\/\//.test(link.href)) {
      contextMenu.open(event, [
        { id: 'link-open', label: '打开链接', icon: <ArrowUpRight size={15} />, onSelect: () => link.click() },
        { id: 'link-copy', label: '复制链接地址', icon: <Copy size={15} />, onSelect: () => copy(link.href, '链接地址已复制。') },
      ], '链接'); return;
    }
    if (target.closest('[role="dialog"]')) { contextMenu.close(); return; }
    const modelNode = target.closest('tr[data-model-id],[data-model-context-id]');
    const modelId = modelNode?.getAttribute('data-model-id') ?? modelNode?.getAttribute('data-model-context-id');
    const model = data.models.find(item => item.id === modelId);
    if (model) { contextMenu.open(event, modelMenu(model), modelLabel(model)); return; }
    const providerNode = target.closest('[data-source-id],article[data-provider-id],[data-provider-connection]');
    const providerId = providerNode?.getAttribute('data-source-id') ?? providerNode?.getAttribute('data-provider-id') ?? providerNode?.getAttribute('data-provider-connection');
    const provider = data.providers.find(item => item.id === providerId);
    if (provider) { contextMenu.open(event, providerMenu(provider), provider.name); return; }
    const toolNode = target.closest('[data-tool-id],[data-tool-binding],[data-tool-workspace]');
    const toolId = toolNode?.getAttribute('data-tool-id') ?? toolNode?.getAttribute('data-tool-binding') ?? toolNode?.getAttribute('data-tool-workspace');
    if (isActiveToolId(toolId)) { contextMenu.open(event, toolMenu(toolId), toolInfo[toolId].name); return; }
    const value = target.closest('.copy-value')?.querySelector('code')?.getAttribute('title');
    if (value) { contextMenu.open(event, [{ id: 'value-copy', label: '复制', icon: <Copy size={15} />, onSelect: () => copy(value, '已复制。') }], '复制内容'); return; }
    contextMenu.open(event, pageMenu(), 'ModelDock');
  };
  const handleContextKey = (event: ReactKeyboardEvent<HTMLElement>) => {
    if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return;
    const target = event.target instanceof Element ? event.target : null;
    if (!target || target.closest('[data-context-menu],input,textarea,select,[contenteditable]:not([contenteditable="false"])') || window.getSelection()?.toString()) return;
    event.preventDefault();
    const anchor = target.closest('tr[data-model-id],[data-model-context-id],[data-source-id],[data-provider-id],[data-tool-id],[data-tool-binding]') ?? target;
    const rect = anchor.getBoundingClientRect();
    anchor.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: rect.left + 8, clientY: Math.min(rect.bottom, window.innerHeight - 8) }));
  };
  const providerRow = (provider: Provider, forTool = false) => {
    const selected = forTool && currentSourceIds.includes(provider.id);
    const providerModels = data.models.filter(model => model.providerId === provider.id);
    const defaultTestModel = connectionTestModel(provider.id);
    const testResult = tests[provider.id];
    const testing = !!busy[`test-${provider.id}`];
    const unavailableReason = providerUnavailableReason(provider, selectedTool);
    return <article className={`provider-row ${selected ? 'selected' : ''} ${!provider.enabled ? 'muted-card' : ''}`} key={provider.id} data-provider-id={provider.id} tabIndex={0} aria-haspopup="menu">
      {forTool && <label className="provider-inline-select" title={selected ? '取消选择此供应商' : unavailableReason || '选择此供应商'}><input type="checkbox" data-action="select-tool-provider" data-tool-id={selectedTool} data-provider-id={provider.id} checked={selected} disabled={!bridge || providerSelectionBusy || !selected && !!unavailableReason} aria-label={`为 ${toolInfo[selectedTool].name} 选择 ${provider.name}`} onChange={event => void saveInlineBinding(selectedTool, event.target.checked ? [...currentSourceIds, provider.id] : currentSourceIds.filter(id => id !== provider.id))} /><span className="sr-only">{provider.name}</span></label>}
      <span className="provider-monogram openai-compatible" aria-hidden="true"><ProviderIcon preset={provider.presetId} name={provider.name} /></span>
      <div className="provider-row-main">
        <div className="provider-row-title"><h3>{forTool || selectedProviderId === provider.id ? provider.name : <button type="button" className="provider-details-link" data-action="open-provider" onClick={() => selectProvider(provider.id)}>{provider.name}</button>}</h3><span className={`badge ${!provider.enabled || !provider.baseUrl ? 'neutral' : provider.authStatus === 'ready' ? 'positive' : provider.authStatus === 'error' ? 'negative' : 'warning'}`}><span className="status-dot" />{providerStatus(provider)}</span></div>
        <div className="provider-row-meta"><CopyValue value={provider.baseUrl} label={`${provider.name} URL`} onCopy={copy} /><span>{providerModels.length} 个模型</span></div>
        {forTool && !!unavailableReason && <div className="provider-selection-hint">{unavailableReason}{selected ? '，已保存的选择可取消' : ''}</div>}
        {testing ? <div className="test-result testing" role="status"><span>正在测试：{runningTestModels[provider.id]?.upstreamId}…</span></div> : testResult && <div data-connection-result data-success={testResult.ok} data-outcome={testResult.outcome} data-status-code={testResult.statusCode} data-tested-model={testResult.testedModel} data-wire-api={testResult.wireApi} data-duration-ms={testResult.durationMs} className={`test-result ${testResult.ok ? 'ok' : 'failed'}`} role={testResult.ok ? 'status' : 'alert'}><span>上次测试：{testResult.testedModel ? `${testResult.testedModel} · ` : ''}{testResult.message}</span><small>{testResult.statusCode !== undefined && `HTTP ${testResult.statusCode}`}{testResult.statusCode !== undefined && testResult.durationMs !== undefined && ' · '}{testResult.durationMs !== undefined && `${Math.round(testResult.durationMs)} ms`}</small></div>}
      </div>
      <div className="provider-row-side">
      <div className="provider-row-actions">
        <button data-action="test-provider" className="icon-button" disabled={testing || !defaultTestModel} title={defaultTestModel ? `测试连接：${defaultTestModel.upstreamId}` : '请先添加模型后再测试连接'} aria-label={`检测 ${provider.name} 连接`} onClick={() => void testProvider(provider)}><BusyIcon active={testing}><Activity size={16} /></BusyIcon></button>
        <button className="icon-button" aria-label={`编辑 ${provider.name}`} title="编辑供应商" onClick={() => editProvider(provider)}><Pencil size={16} /></button>
        <button className="icon-button danger-icon" data-action="delete-provider" disabled={!bridge || !!busy.delete || anyToolOperationPending()} title="删除全局供应商及关联模型" aria-label={`删除 ${provider.name}`} onClick={() => deleteProvider(provider)}><Trash2 size={15} /></button>
      </div>
      <label className={`provider-test-default ${testing || !defaultTestModel ? 'disabled' : ''}`} data-default-test-model data-model-id={defaultTestModel?.id} title={defaultTestModel ? `点击切换测试模型：${defaultTestModel.upstreamId}` : '此供应商尚未添加模型'}>
        <span>默认测试模型</span><code>{defaultTestModel ? defaultTestModel.upstreamId : '尚未添加模型'}</code><ChevronDown size={12} />
        <select data-action="select-test-model" aria-label={`选择 ${provider.name} 的测试模型`} value={defaultTestModel?.id ?? ''} disabled={testing || !defaultTestModel} onChange={event => selectTestModel(provider.id, event.target.value)}>
          {!providerModels.length && <option value="">尚未添加模型</option>}
          {providerModels.map(model => <option key={model.id} value={model.id}>{model.upstreamId} · {protocolLabel(model)}{!model.enabled ? '（已停用）' : ''}</option>)}
        </select>
      </label>
      </div>
    </article>;
  };
  const modelTable = (models: Model[]) => <ModelListViewport key={models[0]?.providerId} models={models}>{visible => <table className="models-table">
    <thead><tr><th>显示名称 / 简称</th><th>供应商 / 上游模型 ID</th><th>接口</th><th>上下文</th><th>能力</th><th>启用</th><th><span className="sr-only">操作</span></th></tr></thead>
    <tbody>{visible.map(model => <tr key={model.id} data-model-id={model.id} tabIndex={0} aria-haspopup="menu">
      <td><div className="model-name"><span className="model-icon"><Box size={17} /></span><div><strong>{modelLabel(model)}</strong><CopyValue value={modelLocalAlias(model)} label={`模型简称 ${modelLocalAlias(model)}`} onCopy={copy} /></div></div></td>
      <td><div className="table-provider"><strong>{data.providers.find(provider => provider.id === model.providerId)?.name ?? '供应商已移除'}</strong><CopyValue value={model.upstreamId} label={`模型 ID ${model.upstreamId}`} onCopy={copy} /></div></td>
      <td><span className="protocol-tag">{protocolLabel(model)}</span></td><td><span className="context-tag">{contextLabel(model.contextWindow)}</span></td>
      <td><div className="capability-tags">{model.tools && <span title="工具调用"><Terminal size={13} /></span>}{model.vision && <span title="图片输入"><Sparkles size={13} /></span>}{!model.tools && !model.vision && <span className="text-capability">文本</span>}</div></td>
      <td><Toggle checked={model.enabled} onChange={enabled => void toggleModel(model, enabled)} label={`${model.enabled ? '停用' : '启用'} ${model.alias}`} disabled={busy[`model-${model.id}`]} /></td>
      <td><div className="row-actions"><button data-action="edit-model" className="icon-button" aria-label={`编辑 ${model.alias}`} title="编辑模型" onClick={() => editModel(model)}><Pencil size={14} /></button><button className="icon-button danger-icon" aria-label={`删除 ${model.alias}`} title="删除模型" onClick={() => deleteModel(model)}><Trash2 size={14} /></button></div></td>
    </tr>)}</tbody>
  </table>}</ModelListViewport>;

  const toolProviderSelection = <section className="tool-provider-selection">
          <div className="section-heading tool-source-heading"><h2>可用供应商<span className="count-tag">{data.providers.length}</span></h2><div className="tool-source-batch-actions"><button className="button small secondary" data-action="select-all-tool-providers" disabled={!bridge || providerSelectionBusy || !availableToolProviderIds.length} title="选择全部已启用、有凭据且有可用模型的来源，包含搜索结果外的来源" onClick={() => void saveInlineBinding(selectedTool, availableToolProviderIds)}><CheckCheck size={14} />全选可用</button><button className="button small secondary" data-action="clear-tool-providers" disabled={!bridge || providerSelectionBusy || !currentSourceIds.length} title="清空当前工具的选择及对应配置，包含搜索结果外的来源；保留全局供应商和模型" onClick={() => void saveInlineBinding(selectedTool, [])}><X size={14} />清空选择</button></div><label className="search-box"><Search size={15} /><input aria-label="搜索供应商" placeholder="搜索供应商" value={search} onChange={event => setSearch(event.target.value)} /></label></div>
          <p className="tool-source-selection-note">可以同时选择多个供应商。取消勾选只移除对应来源，全局模型保留。</p>
          {filteredProviders.length ? <div className="provider-list">{filteredProviders.map(provider => providerRow(provider, true))}</div> : <EmptyState compact icon={data.providers.length ? <Search size={25} /> : <Plug2 size={25} />} action={!data.providers.length && <button className="button primary" onClick={() => setProviderDraft(freshProvider())}><Plus size={15} />添加 API 供应商</button>} title={data.providers.length ? '没有匹配的供应商' : '还没有供应商'} description={data.providers.length ? '试试其他名称或服务地址。' : '添加供应商和模型后，即可在这里选择。'} />}
  </section>;
  const modelSelection = !!modelChoices.length && <details className="tool-model-selection" key={selectedTool} data-tool-models={selectedTool}>
    <summary>选择同步模型 <span className="count-tag">{currentModels.length} / {modelChoices.length}</span>
      <span>{exactModelFilter ? '仅同步勾选的模型' : '全部兼容模型'}</span>
    </summary>
    <div className="model-selection-actions">
      <p>取消勾选后只同步选中的模型。选择全部后，后续同步也会包含新添加的兼容模型。</p>
      <button className="button small secondary" data-action="select-all-tool-models" disabled={!bridge || currentToolBusy || !exactModelFilter && currentBinding.enabled} onClick={() => void saveToolModels(selectedTool)}>选择全部</button>
    </div>
    <div className="tool-model-list">{modelChoices.map(model => {
      const checked = currentModelIds.has(model.id);
      return <label key={model.id} data-model-context-id={model.id} className={`tool-model-option ${checked ? 'selected' : ''}`}>
        <input type="checkbox" data-action="select-tool-model" data-model-id={model.id} checked={checked}
          disabled={!bridge || currentToolBusy} onChange={event => {
            const next = new Set(currentModelIds);
            if (event.target.checked) next.add(model.id); else next.delete(model.id);
            void saveToolModels(selectedTool, [...next]);
          }} />
        <span><strong>{modelLabel(model)}</strong><small>{model.upstreamId}</small></span>
        {model.id === currentDefault?.id && <span className="badge neutral">首选</span>}
      </label>;
    })}</div>
  </details>;

  return <div className="app-shell" onContextMenu={handleContextMenu} onKeyDown={handleContextKey}>
    <ResizableSidebar>
      <nav className="sidebar-functions" aria-label="功能导航">
        <button data-page="providers" className={`nav-item ${page === 'providers' && !selectedProvider ? 'active' : ''}`} aria-current={page === 'providers' && !selectedProvider ? 'page' : undefined} onClick={() => navigate('providers')}><KeyRound size={18} /><span>供应商管理</span></button>
        <button data-page="diagnostics" className={`nav-item ${page === 'diagnostics' ? 'active' : ''}`} aria-current={page === 'diagnostics' ? 'page' : undefined} onClick={() => navigate('diagnostics')}><Activity size={18} /><span>诊断日志</span></button>
      </nav>
      <div className="sidebar-navigation" data-sidebar-navigation>
        <ToolNavigation tools={activeToolIds.map(id => ({ id, name: id === 'copilot' ? 'Copilot app' : toolInfo[id].name, connected: bindingFor(id).enabled }))} selectedTool={selectedTool} active={page === 'tools'} onSelect={selectTool} />
        <ProviderNavigation providers={data.providers} selectedProviderId={selectedProviderId} active={page === 'providers'} onSelect={selectProvider} onAddApi={() => setProviderDraft(freshProvider())} />
      </div>
      <div className="sidebar-bottom"><div className="sidebar-local-info"><strong>ModelDock</strong><small title={`${data.version ? `v${data.version}` : '桌面预览'} · BYOK`}>{data.version ? `v${data.version}` : '桌面预览'} · BYOK</small></div><div className="sidebar-bottom-actions"><button data-page="settings" className={`sidebar-icon sidebar-settings ${page === 'settings' ? 'active' : ''}`} aria-current={page === 'settings' ? 'page' : undefined} title="设置" aria-label="打开设置" onClick={() => navigate('settings')}><Settings2 size={18} /></button><button className="sidebar-icon" title="打开数据目录" aria-label="打开数据目录" onClick={() => void run('open-dir', () => bridge!.openDataDir())}><FolderOpen size={17} /></button></div></div>
    </ResizableSidebar>
    <div className="main-shell">
      <header className="topbar"><div className="breadcrumbs">{page === 'providers' && selectedProvider && <button className="text-button" onClick={() => navigate('providers')}>供应商管理 <ArrowRight size={14} /></button>}<strong>{detailTitle}</strong></div><div className="topbar-right"><span className={`bridge-status ${isConnected ? 'connected' : ''}`} title={isConnected ? '桌面已连接' : loadError || '桌面未连接'}><span className="status-dot" />{!bridge ? '界面预览' : loadError ? '连接异常' : !snapshot ? '读取配置中' : '桌面已连接'}</span><button className="icon-button" aria-label="刷新本机配置" title="刷新" onClick={() => { setSecretVisibilityRevision(value => value + 1); void run('refresh', refresh); }}><RefreshCw size={15} className={busy.refresh ? 'spin' : ''} /></button></div></header>
      <main className="main-content">
        {(!bridge || loadError) && <div className="bridge-banner"><Unplug size={17} /><span>{!bridge ? '当前为界面预览。桌面桥未连接，未读取任何本机供应商或模型。' : `暂时无法读取本机配置：${loadError}`}</span>{!!bridge && <button onClick={() => void refresh()}>重试<RefreshCw size={13} /></button>}</div>}
        {page === 'settings' && <SettingsPanel api={bridge} snapshot={preferences} onSave={savePreferences} notify={notify} dataDir={data.dataDir} version={data.version} />}
        {page === 'diagnostics' && <Suspense fallback={<p role="status">正在加载诊断日志…</p>}>
          <DiagnosticsPanel api={bridge} notify={notify} />
        </Suspense>}

        {page === 'tools' && <div className={`tool-workspace ${currentSingleEntry ? 'single-entry-workspace' : ''}`} data-tool-workspace={selectedTool} data-source-selection={currentSingleEntry ? 'single' : 'multiple'}>
          <div className="tool-detail-summary tool-inline-summary" data-tool-binding={selectedTool}
            data-claude-connection-kind={selectedTool === 'claude-code' && currentTargetUrl ? 'direct-api' : undefined}
            data-connection-mode="direct" data-selected-provider-count={currentSourceIds.length} data-selected-model-count={currentModels.length}>
            <div className="tool-inline-heading">
              <ToolIcon tool={selectedTool} />
              <div><strong>{toolInfo[selectedTool].subtitle}</strong>
                <span>{currentSingleEntry ? currentDirectProvider?.name ?? '尚未选择直连供应商' : `${currentSourceIds.length} 家供应商`} · {currentModels.length} 个模型</span>
              </div>
              <span className={`badge ${currentRestored || currentDelivery?.kind === 'applied' ? 'positive' : toolSyncErrors[selectedTool] || currentSourceIds.length ? 'warning' : 'neutral'}`} data-tool-application-status data-tool-application-state={currentApplicationState}>{deliveryLabel()}</span>
              <button className="button small secondary" data-action="restore-official-tool-config" disabled={!bridge || currentToolBusy} onClick={() => restoreOfficialConfig(selectedTool)}>
                <BusyIcon active={!!busy[`restore-tool-${selectedTool}`]}><RotateCcw size={14} /></BusyIcon>{currentRestore.label}
              </button>
            </div>
            <p className="tool-inline-explanation byok-sync-note"><KeyRound size={15} />
              <span>更改选择 400 毫秒后，ModelDock 会备份原配置，并将所选供应商的地址、API Key 和真实模型 ID 同步到此工具。同步后可退出 ModelDock。</span>
            </p>
            {currentSingleEntry && <div className="single-entry-direct-source"><label>直连供应商<select data-action="single-entry-direct-provider" data-tool-id={selectedTool} aria-label={`${toolInfo[selectedTool].name} 直连供应商`} value={currentSourceIds[0] ?? ''} disabled={!bridge || currentToolBusy} onChange={event => void saveInlineBinding(selectedTool, event.target.value ? [event.target.value] : [])}><option value="">请选择原生 API 供应商</option>{data.providers.map(provider => { const reason = providerUnavailableReason(provider, selectedTool); return <option key={provider.id} value={provider.id} disabled={!!reason}>{provider.name}{reason ? `（${reason}）` : ''}</option>; })}</select></label></div>}
            {currentSingleEntry && !!currentTargetUrl && <p className="single-entry-target" data-single-entry-target={selectedTool} data-target-kind="direct-api"><span>供应商原生入口</span><code>{currentTargetUrl}</code></p>}
            {currentSingleEntry && !data.providers.length && <div><button className="button small secondary" onClick={() => setProviderDraft(freshProvider(selectedTool === 'claude-code' ? 'anthropic' : 'openai'))}><Plus size={14} />添加 API 供应商</button></div>}
            <div className="tool-inline-controls">
              <label>{currentPreferenceLabel}<select aria-label={`${toolInfo[selectedTool].name} ${currentPreferenceLabel}`} data-action="tool-default-model"
                disabled={!bridge || currentToolBusy || !currentModels.length} value={currentDefault?.id ?? ''} onChange={event => void saveInlineBinding(selectedTool, currentSourceIds, event.target.value)}>
                {!currentModels.length && <option value="">未设置</option>}
                {currentModels.map(model => <option key={model.id} value={model.id}>{modelLabel(model)}{model.displayName !== model.upstreamId && ` · ${model.upstreamId}`}</option>)}
              </select></label>
              <div className="tool-inline-actions">
                <button className="button small secondary" data-action="preview-tool-config" disabled={!bridge || currentToolBusy || !currentModels.length && !currentCanClear}
                  onClick={() => void showPreview(selectedTool)}><BusyIcon active={!!busy[`preview-${selectedTool}`]}><FileCode2 size={14} /></BusyIcon>预览配置</button>
                <button className="button small primary" data-action="apply-tool-config" disabled={!bridge || currentToolBusy || !currentModels.length && !currentCanClear}
                  title={currentModels.length ? '重新同步所选模型与供应商' : currentOnlySelected ? '清理自定义模型来源' : '清理 ModelDock 管理的来源'}
                  onClick={() => void applyTool(selectedTool)}><BusyIcon active={!!busy[`apply-tool-${selectedTool}`]}><CheckCheck size={14} /></BusyIcon>重新同步</button>
                <button className="button small secondary" data-action="undo-tool-sync" disabled={!bridge || currentToolBusy || !toolUndoStatuses[selectedTool]?.available}
                  title={toolUndoStatuses[selectedTool]?.reason ?? '恢复上次同步前的配置和工具选择，保留外部修改'}
                  onClick={() => void undoTool(selectedTool)}><BusyIcon active={!!busy[`undo-tool-${selectedTool}`]}><RotateCcw size={14} /></BusyIcon>撤销上次同步</button>
              </div>
            </div>
            {modelSelection}
            {selectedTool === 'claude-code' && <div className="vscode-scope-option claude-privacy-option"><label><input type="checkbox" data-action="claude-disable-telemetry" checked={currentBinding.claudeDisableTelemetry !== false} disabled={!bridge || currentToolBusy} onChange={event => void saveClaudePrivacy(event.target.checked)} /><span>关闭遥测和非必要联网</span></label><small>默认开启，关闭遥测、错误报告和自动更新；模型请求继续使用所选来源。WebFetch 仍可能进行安全检查；此选项不隔离本地文件，也不限制 MCP 或插件联网。同步后重启 Claude Code 生效。</small></div>}
            {(selectedTool === 'vscode' || selectedTool === 'copilot') && <div className="vscode-scope-option">
              <label><input type="checkbox" data-action={`${selectedTool}-only-selected`} checked={currentOnlySelected}
                disabled={!bridge || currentToolBusy || !currentOnlySelected && !currentModels.length && !currentCanClear} onChange={event => changeSyncScope(selectedTool, event.target.checked)} /><span>仅保留所选供应商</span></label>
              <small>{currentOnlySelected ? '每次同步都会清理' : '开启后将清理'}未选中的{selectedTool === 'vscode' ? ' Custom Endpoint 来源' : '自定义模型来源'}，包括在 ModelDock 之外添加的来源。内置模型不受影响。</small>
            </div>}
            <p className="tool-inline-explanation">{toolInfo[selectedTool].instruction}</p>
            {selectedTool === 'vscode' && <p className="tool-inline-explanation">Copilot 模式需在 VS Code 设置中启用 <code>chat.agentHost.byokModels.enabled</code>，组织策略也可能限制 BYOK。</p>}
            {isOpenCode(selectedTool) && <p className="tool-inline-explanation" data-opencode-target>Desktop 与 TUI 分别保存选择。共用全局文件时，最近一次同步会同时影响两端。请先预览目标路径，同步后退出并重启客户端。项目配置和系统策略可能覆盖全局设置。</p>}
            {selectedTool === 'copilot-cli' && <div className="form-info" data-copilot-cli-entry-guide>
              <Terminal size={19} /><div>
                <strong>在终端使用 Copilot CLI</strong>
                <p>同步后重新启动 <code>copilot</code>，在 <code>/model</code> 中选择模型。<code>copilot --model</code>、<code>COPILOT_MODEL</code> 和项目设置可能覆盖默认模型。</p>
              </div>
            </div>}
            {selectedTool === 'junie' && <div className="form-info junie-entry-guide" data-junie-entry-guide>
              <Terminal size={19} /><div>
                <strong>终端与 IDE 共享默认模型</strong>
                <p>终端运行 <code>junie --model custom:modeldock</code>。在支持 ACP 的 IDE 中，打开 AI Chat 并选择 <b>Junie · ModelDock</b>。切换默认模型后请开启新会话。</p>
                <p>IDE 内置 Junie 独立管理账号和模型。<a href="https://www.jetbrains.com/help/ai-assistant/activate-agents.html" target="_blank" rel="noopener noreferrer">查看内置 Junie 的 API Key 设置 <ArrowUpRight size={12} /></a></p>
              </div>
            </div>}
            {toolSyncErrors[selectedTool] && <p className="tool-inline-sync-error" role="alert" data-tool-sync-error>{toolSyncErrors[selectedTool]}</p>}
            {currentRestored && <p className="tool-inline-delivery" role="status" data-tool-official-restored>{currentRestore.completed}：<code>{toolRestoreLocations[selectedTool]}</code></p>}
            {currentDelivery && <p className="tool-inline-delivery" role="status">{currentCleared ? currentOnlySelected ? '已清理自定义来源：' : '已清理 ModelDock 来源：' : currentDelivery.kind === 'applied' ? selectedTool === 'copilot' ? 'Copilot 模型注册表：' : '已写入：' : currentDelivery.kind === 'undone' ? '已撤销上次同步：' : '已导出：'}<code>{currentDelivery.location}</code></p>}
          </div>
          {!currentSingleEntry && toolProviderSelection}
        </div>}

        {page === 'providers' && (selectedProvider ? <>
          <div className="provider-list">{providerRow(selectedProvider)}</div>
          <section className="connection-fields" data-provider-connection={selectedProvider.id} key={`${selectedProvider.id}-${secretVisibilityRevision}`}><div><h3>URL</h3><CopyValue value={selectedProvider.baseUrl} label="供应商 URL" onCopy={copy} /></div><div><h3>API Key</h3><SecretField available={!!bridge && selectedProvider.hasSecret} reveal={() => bridge!.revealProviderKey(selectedProvider.id)} copy={() => bridge!.copyProviderKey(selectedProvider.id)} notify={notify} /></div>{selectedProvider.claudeBaseUrl && <div><h3>Claude Code URL</h3><CopyValue value={selectedProvider.claudeBaseUrl} label="Claude Code URL" onCopy={copy} /></div>}</section>
          <div className="provider-details"><div><span>接入方式</span><strong>{presetById(selectedProvider.presetId)?.name ?? '自定义 API'}</strong></div><div><span>可用模型</span><strong>{data.models.filter(model => model.providerId === selectedProvider.id && model.enabled).length} 个已启用</strong></div><div><span>备注</span><strong>{selectedProvider.note || '暂无备注'}</strong></div></div>
          <section className="panel provider-models"><div className="section-heading"><h2>供应商模型<span className="count-tag">{data.models.filter(model => model.providerId === selectedProvider.id).length}</span></h2><div className="row-actions"><button data-action="discover-models" className="button small primary" disabled={!canDiscover(selectedProvider)} onClick={() => setModelDiscovery({ provider: selectedProvider })}><Download size={15} />获取模型列表</button><button data-action="model-parameters" className="button small secondary" disabled={!data.models.some(model => model.providerId === selectedProvider.id)} onClick={() => setParameterProvider(selectedProvider)}>补全模型参数</button><button data-action="manual-add-model" className="button small secondary" onClick={() => addModel(selectedProvider.id)}><Plus size={15} />手动添加</button></div></div>{data.models.some(model => model.providerId === selectedProvider.id) ? modelTable(data.models.filter(model => model.providerId === selectedProvider.id)) : <EmptyState compact icon={<Layers3 size={25} />} title="还没有模型" description={openCodeApiBase(selectedProvider) ? "可直接浏览公开目录。测试连接和同步前请先保存 API Key。" : "保存 API Key 后，可获取模型列表或手动添加模型，再测试连接。"} action={<button className="button primary" disabled={!canDiscover(selectedProvider)} onClick={() => setModelDiscovery({ provider: selectedProvider })}><Download size={15} />获取模型列表</button>} />}</section>
        </> : <>
          {!!duplicateProviderGroups && <div className="provider-duplicate-banner"><Copy size={17} /><div><strong>发现 {duplicateProviderGroups} 组同名、同地址的供应商</strong><span>核对凭据后可合并重复记录，保留模型和工具选择。</span></div><button type="button" className="button small secondary" data-action="review-provider-duplicates" onClick={() => setShowProviderDuplicates(true)}>整理重复供应商</button></div>}
          <div className="section-heading provider-overview-heading">
            <h2>API 供应商<span className="count-tag">{data.providers.length}</span></h2>
            <label className="search-box"><Search size={15} /><input aria-label="搜索供应商" placeholder="搜索名称或服务地址" value={search} onChange={event => setSearch(event.target.value)} /></label>
            <button type="button" className="button small primary" data-action="new-provider" onClick={() => setProviderDraft(freshProvider())}><Plus size={15} />添加供应商</button>
          </div>
          {filteredProviders.length ? <div className="provider-list">{filteredProviders.map(provider => providerRow(provider))}</div> : <section className="panel">
            <EmptyState icon={data.providers.length ? <Search size={25} /> : <Plug2 size={25} />} title={data.providers.length ? '没有匹配的供应商' : '使用自己的 API Key'}
              description={data.providers.length ? '试试其他名称或服务地址。' : '先添加供应商并获取模型，再从左侧选择工具。每个工具直接连接你选中的供应商。'}
              action={!data.providers.length && <button className="button primary" onClick={() => setProviderDraft(freshProvider())}><Plus size={15} />添加第一个供应商</button>} />
          </section>}
        </>)}
      </main>
    </div>

    {parameterProvider && <ModelParameters key={parameterProvider.id} api={bridge} provider={parameterProvider} notify={notify} onChanged={refresh} onClose={() => setParameterProvider(null)} />}
    {modelDiscovery && <ModelDiscovery key={modelDiscovery.provider.id} api={bridge} provider={modelDiscovery.provider} initialResult={modelDiscovery.initialResult} onParameters={data.models.some(model => model.providerId === modelDiscovery.provider.id) ? () => { setParameterProvider(modelDiscovery.provider); setModelDiscovery(null); } : undefined} notify={notify} onClose={() => setModelDiscovery(null)} onManualAdd={() => { const id = modelDiscovery.provider.id; setModelDiscovery(null); addModel(id); }} onAdded={refresh} />}
    {showProviderDuplicates && <ProviderDuplicates api={bridge} notify={notify} onClose={() => setShowProviderDuplicates(false)} onChanged={refresh} onEdit={id => { const provider = data.providers.find(item => item.id === id); if (provider) { setShowProviderDuplicates(false); editProvider(provider); } }} />}
    {providerDraft && <Modal title={providerDraft.id ? '编辑供应商' : '添加 API 供应商'} subtitle="选择服务，填写地址与 API Key。" onClose={() => setProviderDraft(null)}>
      <form onSubmit={event => { event.preventDefault(); void saveProvider(); }}>
        <div className="modal-body">
          <div className="field-label">API 服务预设{providerDraft.id && <span className="optional">保留原有接入方式</span>}</div>
          <div className="provider-kind-picker preset-picker api-presets">
            {providerPresets.filter(preset => !providerDraft.id || providerDraft.presetId === preset.id).map(preset => <button type="button" key={preset.id} data-preset-id={preset.id} className={providerDraft.presetId === preset.id ? 'selected' : ''} disabled={!!providerDraft.id} onClick={() => { if (providerDraft.presetId !== preset.id) { setDraftKeyVisible(false); setProviderDraft(freshProvider(preset.id)); } }}>
              <ProviderIcon preset={preset.id} /><strong>{preset.name}</strong>{providerDraft.presetId === preset.id && <Check size={14} className="kind-check" />}
            </button>)}
          </div>
          <label className="form-field">供应商名称<input required maxLength={80} placeholder="给这个服务或账号取一个名称" value={providerDraft.name} onChange={event => setProviderDraft({ ...providerDraft, name: event.target.value })} /></label>
          {!!draftExistingProviders.length && <div className="provider-draft-existing"><CircleHelp size={17} /><div><strong>同名、同地址的供应商已存在</strong><p>相同密钥会复用已有记录。更换密钥请编辑原记录；不同账号请使用不同名称。</p></div><button type="button" className="button small secondary" onClick={() => draftExistingProviders.length > 1 ? (setProviderDraft(null), setShowProviderDuplicates(true)) : editProvider(draftExistingProviders[0])}>{draftExistingProviders.length > 1 ? '整理重复记录' : '编辑已有记录'}</button></div>}
            <label className="form-field">API 服务地址<input type="url" placeholder="填写控制台提供的 API 根地址" value={providerDraft.baseUrl} onChange={event => setProviderDraft({ ...providerDraft, baseUrl: event.target.value })} /><small>{!providerDraft.baseUrl ? '地址可以稍后填写；当前可保存为草稿，补全后再检测连接。' : '预设地址可编辑，请使用与你的账号或套餐对应的入口。'}</small></label>
            <label className="form-field">Claude Code 接口地址（可选）<input data-field="claude-base-url" type="url" placeholder="Anthropic Messages 兼容服务地址" value={providerDraft.claudeBaseUrl ?? ''} onChange={event => setProviderDraft({ ...providerDraft, claudeBaseUrl: event.target.value })} /><small>Claude Code 使用同一把 API Key。留空时使用已知的官方兼容地址，或直接使用 Messages 模型所属的 API 地址。</small></label>
            {draftPreset && <div className="preset-help"><CircleHelp size={16} /><div><p>{draftPreset.note}</p>{draftPreset.docsUrl && <a href={draftPreset.docsUrl} target="_blank" rel="noopener noreferrer">查看供应商说明<ArrowUpRight size={12} /></a>}</div></div>}
            <label className="form-field">API Key<span className="input-with-icon"><KeyRound size={15} /><input type={draftKeyVisible ? 'text' : 'password'} autoComplete="new-password" placeholder={providerDraft.id ? '留空保留已保存的 API Key' : '粘贴此服务的 API Key'} value={providerDraft.apiKey} onChange={event => setProviderDraft({ ...providerDraft, apiKey: event.target.value })} /><button type="button" className="icon-button" aria-label={draftKeyVisible ? '隐藏输入的 API Key' : '显示输入的 API Key'} aria-pressed={draftKeyVisible} onClick={() => setDraftKeyVisible(!draftKeyVisible)}><Eye size={15} /></button></span>{providerDraft.id && <small>已有密钥不回填；输入新密钥即可替换。</small>}</label>
            <label className="form-field">Messages 鉴权方式<select data-field="messages-auth" value={providerDraft.messagesAuth ?? 'bearer'} onChange={event => setProviderDraft({ ...providerDraft, messagesAuth: event.target.value as 'api-key' | 'bearer' })}><option value="api-key">API Key（x-api-key）</option><option value="bearer">Bearer Token（Authorization）</option></select><small>仅用于 Anthropic Messages 接口，请按供应商要求选择；其他 OpenAI 接口不受影响。Anthropic 新模板默认 API Key，自定义及未设置的历史来源默认 Bearer Token。</small></label>
          <label className="form-field">备注<input placeholder="可选，记录账号或服务的用途" maxLength={300} value={providerDraft.note} onChange={event => setProviderDraft({ ...providerDraft, note: event.target.value })} /></label>
          <div className="form-switch-row"><div><strong>启用供应商</strong><small>让工具可以选择此来源的模型。</small></div><Toggle checked={providerDraft.enabled} onChange={enabled => setProviderDraft({ ...providerDraft, enabled })} label="启用供应商" /></div>
        </div>
        <div className="modal-footer"><button type="button" className="button secondary" onClick={() => setProviderDraft(null)}>取消</button><button type="submit" className="button primary" disabled={busy['save-provider']}><BusyIcon active={!!busy['save-provider']}><Check size={16} /></BusyIcon>{!providerDraft.baseUrl.trim() ? '保存草稿' : '保存供应商'}</button></div>
      </form>
    </Modal>}
    {modelDraft && <Modal title={modelDraft.id ? '编辑模型' : '添加模型'} subtitle="不同供应商可以使用相同的模型名。工具调用时使用上游模型 ID。" onClose={() => setModelDraft(null)}>
      <form onSubmit={event => { event.preventDefault(); void saveModel(); }}><div className="modal-body">
        <label className="form-field">模型来源<select value={modelDraft.providerId} required onChange={event => updateModelIdentity({ providerId: event.target.value, wireApi: modelDraft.id ? modelDraft.wireApi : presetById(data.providers.find(provider => provider.id === event.target.value)?.presetId)?.defaultWireApi ?? 'responses' })}><option value="">选择供应商</option>{data.providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name} · {presetById(provider.presetId)?.name ?? '自定义 API'}</option>)}</select></label>
        <label className="form-field">上游模型 ID<input data-field="upstream-id" required placeholder="例如：gpt-6.3-astra / glm-5.3" list="discovered-models" value={modelDraft.upstreamId} onChange={event => updateModelIdentity({ upstreamId: event.target.value, alias: !modelDraft.alias || modelDraft.alias === modelDraft.upstreamId ? event.target.value : modelDraft.alias, displayName: !modelDraft.displayName || modelDraft.displayName === modelDraft.upstreamId ? event.target.value : modelDraft.displayName })} /><datalist id="discovered-models">{[...new Set(data.models.filter(model => model.providerId === modelDraft.providerId).map(model => model.upstreamId))].map(id => <option key={id} value={id} />)}</datalist><small>填写供应商实际接受的模型 ID，也可通过获取模型列表批量添加。</small></label>
        <div className="form-columns"><label className="form-field">模型简称<input data-field="model-local-alias" required placeholder="例如：glm-5.3" value={modelDraft.alias} onChange={event => setModelDraft({ ...modelDraft, alias: event.target.value })} /><small>仅在当前供应商内区分；跨供应商可重名。</small></label><label className="form-field">显示名称<input data-field="model-display-name" placeholder="可与其他模型相同" value={modelDraft.displayName} onChange={event => setModelDraft({ ...modelDraft, displayName: event.target.value })} /><small>在列表中按供应商区分。</small></label></div>
        {modelDraftProvider && modelDraft.alias.trim() && <div className="model-route-preview">{modelRoutePreview.error ? <span role="alert">{modelRoutePreview.error}</span> : <><strong>{modelDisplayLabel({ ...modelDraft, displayName: modelDraft.displayName || modelDraft.alias }, modelDraftProvider)}</strong><small>本地标识：<code data-field="model-route-preview">{modelRoutePreview.alias}</code></small></>}</div>}
        <div className="form-columns"><label className="form-field">调用接口<select data-field="wire-api" value={modelDraft.wireApi} onChange={event => updateModelIdentity({ wireApi: event.target.value as Model['wireApi'] })}><option value="responses">Responses</option><option value="chat-completions">Chat Completions</option><option value="messages">Messages · Anthropic</option></select></label><label className="form-field">上下文长度（0 表示未设置）<input data-field="context-window" type="number" required min="0" step="1" value={modelDraft.contextWindow} onChange={event => updateModelParameters({ contextWindow: Number(event.target.value) }, ['contextWindow'])} /></label></div>
        <div className="model-official-parameters" data-field="official-parameters">
          <div className="model-official-heading"><strong>{modelDraftMetadata || modelDraftReasoningMetadata ? '模型维护参数' : '可手动配置模型参数'}</strong><button type="button" className="button secondary" data-action="apply-official-model-parameters" disabled={!modelDraftMetadata && !modelDraftReasoningMetadata} onClick={applyOfficialParameters}>{modelOfficialParametersApplied ? <Check size={14} /> : <RefreshCw size={14} />}{modelOfficialParametersApplied ? '已填入草稿' : '应用维护参数'}</button></div>
          {modelOfficialParametersApplied && <small role="status" data-field="official-parameters-applied">参数已填入当前草稿；请保存，再重新同步所用工具。</small>}
          {modelDraftReasoningMetadata?.reasoningDefaultsSource === 'builtin' && <small data-field="builtin-reasoning-defaults">思考等级：内置默认，可在下方调整。</small>}
          {modelDraftMetadata ? <>
            <small>核对日期：{modelDraftMetadata.verifiedAt} · <a href={modelDraftMetadata.sourceUrl} target="_blank" rel="noreferrer">查看官方来源</a></small>
            <small>参数参考：上下文 {number(modelDraftMetadata.contextWindow)}{modelDraftMetadata.maxInputTokens ? ` · 最大输入 ${number(modelDraftMetadata.maxInputTokens)}` : ''}{modelDraftMetadata.maxOutputTokens ? ` · 最大输出 ${number(modelDraftMetadata.maxOutputTokens)}` : ''} tokens。下面的输出预算可小于支持上限。</small>
            {modelDraftMetadata.notes && <small>{Array.isArray(modelDraftMetadata.notes) ? modelDraftMetadata.notes.join(' ') : modelDraftMetadata.notes}</small>}
            <small>官方模型规格不代表当前套餐或自定义服务的可用额度；实际接口提供的限制优先。</small>
            <small>{modelDraft.id ? '已有模型保留当前设置，点击上方按钮才会更新；应用后请保存。' : '已知模型自动填入未手改的参数；手动设置的 0、关闭选项和其他参数会保留。'}</small>
          </> : <small>长度和图片等参数按当前来源的实际设置保留，可手动调整；思考等级采用维护参数。未设置的长度保留为 0。</small>}
        </div>
        <div className="form-columns"><label className="form-field">输入上限（0 自动）<input data-field="max-input-tokens" type="number" min="0" step="1" value={modelDraft.maxInputTokens ?? 0} onChange={event => updateModelParameters({ maxInputTokens: Number(event.target.value) }, ['maxInputTokens'])} /></label><label className="form-field">输出预算（0 自动）<input data-field="max-output-tokens" type="number" min="0" step="1" value={modelDraft.maxOutputTokens ?? 0} onChange={event => updateModelParameters({ maxOutputTokens: Number(event.target.value) }, ['maxOutputTokens'])} /><small>限制单次回复与思考消耗；无需每次都使用最大输出。</small></label></div>
        <div className="capability-field"><span className="field-label">模型能力</span><label><input type="checkbox" data-field="model-tools" checked={modelDraft.tools} onChange={event => updateModelParameters({ tools: event.target.checked }, ['tools'])} /><Terminal size={16} />工具调用</label><label><input type="checkbox" data-field="model-vision" checked={modelDraft.vision} onChange={event => updateModelParameters({ vision: event.target.checked }, ['vision'])} /><Sparkles size={16} />图片输入</label><label><input type="checkbox" data-field="model-thinking" checked={modelDraftThinking} onChange={event => updateModelParameters(event.target.checked ? { thinking: true } : { thinking: false, reasoningEfforts: [], defaultReasoningEffort: undefined, reasoningEffortFormat: undefined, adaptiveThinking: false, minThinkingBudget: undefined, maxThinkingBudget: undefined }, event.target.checked ? ['thinking'] : ['thinking', 'reasoningEfforts', 'defaultReasoningEffort', 'reasoningEffortFormat', 'adaptiveThinking', 'minThinkingBudget', 'maxThinkingBudget'])} /><Zap size={16} />支持思考</label></div>
        {modelDraftThinking && <div className="capability-field reasoning-field"><span className="field-label">可选思考等级</span>{REASONING_EFFORTS.map(level => <label key={level}><input type="checkbox" data-field={`reasoning-effort-${level}`} checked={(modelDraft.reasoningEfforts ?? []).includes(level)} onChange={event => updateModelParameters(reasoningSelectionPatch(modelDraft, level, event.target.checked), ['reasoningEfforts', 'defaultReasoningEffort', 'reasoningEffortFormat'])} />{reasoningEffortLabels[level]}</label>)}</div>}
        {modelDraftThinking && <p className="model-parameter-note">已勾选的等级会提供给工具选择，可自行增减；默认采用维护参数，缺少官方等级时使用内置默认。</p>}
        {modelDraftThinking && (modelDraft.reasoningEfforts ?? []).length > 0 && <label className="form-field">默认思考强度<select data-field="default-reasoning-effort" value={modelDraft.defaultReasoningEffort ?? ''} onChange={event => updateModelParameters({ defaultReasoningEffort: (event.target.value || undefined) as ReasoningEffort | undefined, reasoningEffortFormat: modelDraft.wireApi }, ['defaultReasoningEffort', 'reasoningEffortFormat'])}><option value="">由工具选择</option>{(modelDraft.reasoningEfforts ?? []).map(level => <option key={level} value={level}>{reasoningEffortLabels[level]}（{level}）</option>)}</select><small>由工具选择时不固定强度；选择最大等级不会自动改变输出预算。</small></label>}
        <div className="form-switch-row"><div><strong>启用模型</strong><small>启用后可以为工具选择此模型。</small></div><Toggle checked={modelDraft.enabled} onChange={enabled => setModelDraft({ ...modelDraft, enabled })} label="启用模型" /></div>
      </div><div className="modal-footer"><button type="button" className="button secondary" onClick={() => setModelDraft(null)}>取消</button><button type="submit" className="button primary" disabled={busy['save-model'] || !!modelRoutePreview.error}><BusyIcon active={!!busy['save-model']}><Plus size={16} /></BusyIcon>{modelDraft.id ? '保存修改' : '添加模型'}</button></div></form>
    </Modal>}

    {preview && <Modal wide title={`${toolInfo[preview.tool].name} 配置预览`} subtitle="预览隐藏密钥。导出文件或应用到工具时会写入所选供应商的 API Key。" onClose={() => setPreview(null)}><div className="modal-body config-preview-body"><div className="config-filename"><FileCode2 size={17} /><strong>{preview.data.filename}</strong><button className="text-button" onClick={() => void copy(preview.data.content, '配置内容已复制。')}><Copy size={14} />复制内容</button></div><pre className="config-code" tabIndex={0}>{preview.data.content}</pre><div className="config-instructions"><CircleHelp size={17} /><div><strong>如何使用</strong><p>{preview.data.instructions}</p></div></div></div><div className="modal-footer"><button className="button secondary" onClick={() => setPreview(null)}>关闭</button><div className="footer-actions">{toolModels(bindingFor(preview.tool)).length > 0 && sourceIdsFor(bindingFor(preview.tool)).length === 1 && <button className="button secondary" disabled={busy["copy-connection-key"]} onClick={() => void run("copy-connection-key", async () => { await bridge!.copyConnectionKey(preview.tool); notify("已复制此工具的连接密钥。"); })}><KeyRound size={16} />复制连接密钥</button>}<button className="button secondary" disabled={toolOperationPending(preview.tool)} onClick={() => void exportTool(preview.tool)}><BusyIcon active={!!busy[`export-tool-${preview.tool}`]}><ArrowDownToLine size={16} /></BusyIcon>导出文件</button>{preview.data.canApply && <button className="button primary" disabled={toolOperationPending(preview.tool)} onClick={() => void applyTool(preview.tool)}><BusyIcon active={!!busy[`apply-tool-${preview.tool}`]}><CheckCheck size={16} /></BusyIcon>应用到工具</button>}</div></div></Modal>}

    {confirm && <Modal title={confirm.title} onClose={() => { if (!busy[confirm.actionKey ?? 'delete']) setConfirm(null); }}>
      <div className="modal-body"><p className="confirm-description">{confirm.description}</p></div>
      <div className="modal-footer">
        <button className="button secondary" data-action={confirm.kind === 'scope' ? 'cancel-tool-scope' : 'cancel-tool-restore'}
          disabled={busy[confirm.actionKey ?? 'delete']} onClick={() => setConfirm(null)}>{confirm.actionLabel ? '取消' : '保留'}</button>
        <button className={confirm.kind === 'restore' ? 'button primary' : 'button danger'}
          data-action={confirm.kind === 'scope' ? 'confirm-tool-scope' : confirm.kind === 'restore' ? 'confirm-tool-restore' : 'confirm-delete'}
          disabled={busy[confirm.actionKey ?? 'delete'] || confirm.kind === 'scope' && currentToolBusy} onClick={() => void run(confirm.actionKey ?? 'delete', async () => { await confirm.action(); setConfirm(null); })}>
          <BusyIcon active={!!busy[confirm.actionKey ?? 'delete']}>{confirm.kind === 'restore' ? <RotateCcw size={16} /> : <Trash2 size={16} />}</BusyIcon>
          {confirm.actionLabel ?? '确认删除'}
        </button>
      </div>
    </Modal>}
    {contextMenu.menu}
    <div className="toast-stack" aria-live="polite">{toasts.map(toast => <div key={toast.id} className={`toast ${toast.tone}`}>{toast.tone === 'success' ? <Check size={17} /> : toast.tone === 'error' ? <Activity size={17} /> : <CircleHelp size={17} />}<span>{toast.message}</span><button aria-label="关闭提示" onClick={() => setToasts(previous => previous.filter(item => item.id !== toast.id))}><X size={14} /></button></div>)}</div>
  </div>;
}

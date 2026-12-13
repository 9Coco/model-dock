import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { DiagnosticsLog, describeError } from './diagnostic-log';
import { diagnosticOperationContext, diagnosticOperationResult, ignoresDiagnosticOperation, isQuietDiagnosticOperation } from './diagnostic-operations';
import type { DiagnosticContext, DiagnosticEvent, DiagnosticLevel, DiagnosticQuery } from '../shared/diagnostic-types';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, session, shell, Tray } from 'electron';
import { getAppIcon } from './app-icon';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { Store } from './store';
import { SettingsManager } from './settings';
import { ModelCatalog } from './catalog';
import { ConnectionTester } from './connection-test';
import { applyCopilotDesktop } from './copilot-sync';
import { ToolSyncUndoManager } from './tool-sync-undo';
import { removeProviderAndSync } from './provider-removal';
import { restoreOfficialConfig } from './tool-restore';
import { restoreToolBinding } from './tool-restore-binding';
import { createSystemNetworkFetch } from './system-network';
import { resolveRuntimeConfig } from './runtime-mode';
import { writeClipboardText } from './clipboard-text';
import { providerApiKey } from './connection-keys';
import { createVault } from './vault';
import { buildConfig, buildCopilotDesktopPlan, applyConfig, connectionKey } from './adapters';
import { isActiveToolId } from '../shared/tool-categories';
import type { ModelDockApi, ModelInput, ProviderInput, ToolBinding, ToolId } from '../shared/types';
import type { AppSettings } from '../shared/settings-types';
import type { ModelSelection } from '../shared/catalog-types';
import type { ConnectionTestInput } from '../shared/connection-types';
import { WindowPresentation } from './window-presentation';
import { installEditContextMenu } from './edit-context-menu';
import { acquireLinuxInstanceGuard } from './linux-instance-guard';
import { applyWaylandColorWorkaround } from './wayland-color';
import { replacePrivateFile } from './private-file';

import { ApiClient } from './api-client';
import { verifyByok } from './byok-smoke';

let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let store: Store;
let preferences: SettingsManager;
let shutdownComplete = false;
let catalog: ModelCatalog;
let connectionTester: ConnectionTester;
let presentation: WindowPresentation | null = null;
let explicitOpenRequested = false;
let quitting = false;
let dataDir = '';
let diagnostics: DiagnosticsLog | undefined;
const diagnosticScope = new AsyncLocalStorage<DiagnosticContext>();
let startupStage: DiagnosticContext['stage'] = 'startup';

function recordDiagnostic(level: DiagnosticLevel, event: DiagnosticEvent, context: DiagnosticContext = {}): void {
  try { diagnostics?.write(level, event, undefined, { ...diagnosticScope.getStore(), ...context }); }
  catch { /* 日志故障不得改变原操作或重复生成日志。 */ }
}
function recordOperationResult(name: keyof ModelDockApi, args: readonly unknown[], result: unknown, durationMs: number): void {
  const item = diagnosticOperationResult(name, args, result, durationMs);
  if (!item) return;
  recordDiagnostic(item.level, item.event, item.context);
}
// 使用 monitor 保留 Node 原有致命异常行为，不把崩溃变成继续运行的隐藏故障。
process.on('uncaughtExceptionMonitor', (error, origin) => recordDiagnostic('error', origin === 'unhandledRejection' ? 'runtime.unhandled_rejection' : 'runtime.uncaught_exception', describeError(error)));

// Apply before Chromium initializes its native Wayland display. Explicit QA
// comparisons can still exercise the unchanged baseline and individual flags.
if (!__MODELDOCK_SMOKE_BUILD__ || !['baseline', 'disable-wayland-color', 'force-srgb'].includes(process.env.MODELDOCK_SMOKE_WINDOW_COLOR_EXPERIMENT ?? '')) {
  applyWaylandColorWorkaround(app.commandLine, process.platform, process.env);
}
const runtimeConfig = resolveRuntimeConfig(__MODELDOCK_RUNTIME_MODE__, process.env);
const devUrl = __MODELDOCK_RUNTIME_MODE__ === 'development' ? runtimeConfig.devUrl : undefined;
if (runtimeConfig.dataDir) {
  mkdirSync(runtimeConfig.dataDir, { recursive: true });
  app.setPath('userData', runtimeConfig.dataDir);
  app.setPath('sessionData', runtimeConfig.dataDir);
}
function toolId(value: unknown): ToolId {
  if (!isActiveToolId(value)) throw new Error('无法识别的工具。');
  return value;
}
function appIcon() {
  return getAppIcon();
}
function revealWindow() {
  explicitOpenRequested = true;
  presentation?.requestOpen();
}
async function createWindow(forceShow = false) {
  const mark = appIcon();
  window = new BrowserWindow({ width: 1080, height: 720, minWidth: 980, minHeight: 680, show: false,
    title: 'ModelDock · 模型坞', backgroundColor: nativeTheme.shouldUseDarkColors ? '#19191c' : '#f8f9fb', icon: mark,
    webPreferences: { preload: join(__dirname, 'preload.cjs'), nodeIntegration: false,
      contextIsolation: true, sandbox: true, webSecurity: true, backgroundThrottling: !__MODELDOCK_SMOKE_BUILD__,
      ...(__MODELDOCK_SMOKE_BUILD__ ? { offscreen: true } : {}) },
  });
  const currentWindow = window;
  installEditContextMenu(currentWindow.webContents);
  const currentPresentation = new WindowPresentation(
    forceShow || explicitOpenRequested || !preferences.get().settings.startHidden,
    focus => {
      if (__MODELDOCK_SMOKE_BUILD__ || currentWindow.isDestroyed() || window !== currentWindow) return;
      if (currentWindow.isMinimized()) currentWindow.restore();
      // Electron must resume the hidden renderer before the window takes focus.
      currentWindow.show();
      if (focus) {
        currentWindow.focus();
        currentWindow.webContents.focus();
      }
      // Commit a fresh visible frame after native/page activation. A cached
      // hidden-window frame must not need the first mouse click to repaint.
      currentWindow.webContents.invalidate();
    },
  );
  presentation = currentPresentation;
  currentWindow.once('ready-to-show', () => currentPresentation.windowDidPaint());
  window.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      const docs = ['api-docs.deepseek.com', 'docs.volcengine.com', 'help.aliyun.com', 'developers.openai.com', 'platform.claude.com', 'code.claude.com', 'ai.google.dev', 'docs.z.ai', 'platform.kimi.ai', 'platform.minimax.io', 'docs.x.ai', 'x.ai', 'opencode.ai', 'github.com', 'docs.github.com', 'code.visualstudio.com', 'www.jetbrains.com'];
      if (target.protocol === 'https:' && docs.includes(target.hostname) && !target.username && !target.password && !target.port) void shell.openExternal(url);
    } catch { /* malformed links are denied */ }
    return { action: 'deny' };
  });
  window.webContents.on('did-fail-load', (_event, errorCode, _description, _url, isMainFrame) => {
    if (isMainFrame && errorCode !== -3) recordDiagnostic('error', 'renderer.load_failed', { stage: 'renderer', exitCode: errorCode });
  });
  window.webContents.on('render-process-gone', (_event, details) => recordDiagnostic('error', 'renderer.crashed', {
    stage: 'renderer', exitCode: details.exitCode, outcome: ['crashed', 'oom', 'killed', 'launch-failed', 'clean-exit'].includes(details.reason) ? details.reason as DiagnosticContext['outcome'] : 'failure',
  }));
  window.on('unresponsive', () => recordDiagnostic('warn', 'renderer.unresponsive', { stage: 'renderer' }));
  window.on('responsive', () => recordDiagnostic('info', 'renderer.recovered', { stage: 'renderer' }));
  window.webContents.on('will-navigate', (event, url) => { if (url !== window?.webContents.getURL()) event.preventDefault(); });
  window.on('close', event => {
    if (shutdownComplete || __MODELDOCK_SMOKE_BUILD__) return;
    event.preventDefault();
    if (quitting) return;
    if (preferences.get().settings.closeToTray && tray) window?.hide();
    else {
      // Finish handling Windows' cancelled WM_CLOSE before requesting a new quit.
      quitting = true;
      setImmediate(() => app.quit());
    }
  });
  window.on('closed', () => { if (window === currentWindow) { window = null; presentation = null; } });
  if (__MODELDOCK_RUNTIME_MODE__ === 'development' && devUrl) {
    const url = new URL(devUrl);
    if (url.hostname !== '127.0.0.1' || url.protocol !== 'http:') throw new Error('开发界面只允许本机地址。');
    await window.loadURL(devUrl);
  } else await window.loadFile(join(__dirname, '../dist/index.html'));
  if (__MODELDOCK_SMOKE_BUILD__) {
    await verifyByok(currentWindow, runtimeConfig.smoke!.outputDir);
    app.quit();
  }
}

function registerIpc() {
  let providerRemovalPending = false;
  let toolRestorePending = false;
  const toolConfigPending = new Set<ToolId>();
  const beforeToolSelections = new Map<ToolId, ToolBinding>();
  const featureHome = __MODELDOCK_SMOKE_BUILD__ ? join(dataDir, 'feature-home') : app.getPath('home');
  const vsCodeAppData = __MODELDOCK_SMOKE_BUILD__ ? join(dataDir, 'feature-appdata') : app.getPath('appData');
  const junieHome = __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.junie') : process.env.JUNIE_HOME;
  const copilotCliHome = __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.copilot-cli') : process.env.COPILOT_HOME;
  const copilotCliProvidersConfig = __MODELDOCK_SMOKE_BUILD__ ? join(copilotCliHome!, 'providers.json') : process.env.COPILOT_PROVIDERS_CONFIG;
  const openCodeOptions = {
    configHome: __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.config') : process.env.XDG_CONFIG_HOME,
    openCodeConfigFile: __MODELDOCK_SMOKE_BUILD__ ? undefined : process.env.OPENCODE_CONFIG,
    openCodeConfigDir: __MODELDOCK_SMOKE_BUILD__ ? undefined : process.env.OPENCODE_CONFIG_DIR,
    openCodeConfigContent: __MODELDOCK_SMOKE_BUILD__ ? undefined : process.env.OPENCODE_CONFIG_CONTENT,
  };
  const copilotHome = __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.copilot')
    : process.env.COPILOT_HOME ? resolve(process.env.COPILOT_HOME) : join(featureHome, '.copilot');
  const paths = {
    ...openCodeOptions, junieHome, copilotCliHome, copilotCliProvidersConfig, copilotHome,
    codexHome: __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.codex') : process.env.CODEX_HOME?.trim() ? resolve(process.env.CODEX_HOME.trim()) : undefined,
    claudeConfigDir: __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.claude') : process.env.CLAUDE_CONFIG_DIR,
  };
  const undoManager = new ToolSyncUndoManager(store, { ...paths, appData: vsCodeAppData, homeDirectory: featureHome });
  const assertEditable = (editingBinding?: ToolId) => {
    if (providerRemovalPending) throw new Error('供应商正在删除并同步，请稍后修改配置。');
    if (toolRestorePending) throw new Error('正在还原官方配置，请稍后修改配置。');
    const savingDuringCopilotSync = editingBinding === 'copilot' && toolConfigPending.size === 1 && toolConfigPending.has('copilot');
    if (toolConfigPending.size && !savingDuringCopilotSync) throw new Error('工具配置正在同步，请稍后修改配置。');
  };
  async function synchronizeTool(id: ToolId): Promise<string> {
    if (toolRestorePending || toolConfigPending.has(id)) throw new Error('此工具配置正在更新，请稍后再试。');
    toolConfigPending.add(id);
    try {
      const binding = store.listBindings().find(item => item.id === id);
      const preview = buildConfig(store, id, false, featureHome, paths);
      if (!preview.canApply) throw new Error(preview.applyUnavailableReason ?? '此工具使用导出配置入口。');
      const operation = id === 'copilot'
        ? () => applyCopilotDesktop(store, buildCopilotDesktopPlan(store, true, binding), copilotHome,
          { syncScope: binding?.copilotSyncScope ?? 'managed', recordUndo: !providerRemovalPending })
        : () => applyConfig(store, id, vsCodeAppData, join(dataDir, 'backups'), featureHome, paths);
      // A deletion has a separate rollback transaction and cannot be undone by restoring a detached source.
      const result = providerRemovalPending ? await operation() : await undoManager.run(id, beforeToolSelections.get(id), operation, binding);
      if (providerRemovalPending) undoManager.clear(id);
      // A newer Copilot choice may already be saved. Its undo baseline is the selection just applied.
      if (id === 'copilot' && binding && !isDeepStrictEqual(binding, store.listBindings().find(item => item.id === id))) beforeToolSelections.set(id, binding);
      else beforeToolSelections.delete(id);
      return result;
    } catch (error) {
      recordDiagnostic('error', 'config.apply', { operation: 'applyConfig', toolId: id, stage: 'configuration', outcome: 'failure', ...describeError(error) });
      throw error;
    } finally { toolConfigPending.delete(id); }
  }
  function handle(name: keyof ModelDockApi, fn: (...args: any[]) => unknown) {
    ipcMain.handle('modeldock:' + name, async (event, ...args: unknown[]) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('拒绝未知页面调用。');
      if (ignoresDiagnosticOperation(name)) return await fn(...args);
      const startedAt = Date.now(), context = { ...diagnosticOperationContext(name, args), traceId: randomUUID() };
      return await diagnosticScope.run(context, async () => {
        if (!isQuietDiagnosticOperation(name)) recordDiagnostic('info', 'operation.started', context);
        try {
          const result = await fn(...args);
          recordOperationResult(name, args, result, Date.now() - startedAt);
          return result;
        } catch (error) {
          recordDiagnostic('error', 'operation.failed', { ...context, ...describeError(error), durationMs: Date.now() - startedAt, outcome: 'failure' });
          throw error;
        }
      });
    });
  }
  // 只接收受信页面的固定异常类型，不提供任意写入诊断日志的 renderer API。
  let lastRendererReport = 0;
  ipcMain.on('modeldock:renderer-diagnostic', (event, input: unknown) => {
    if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame || Date.now() - lastRendererReport < 1000) return;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return;
    const value = input as Record<string, unknown>;
    if (value.kind !== 'error' && value.kind !== 'unhandled-rejection') return;
    lastRendererReport = Date.now();
    recordDiagnostic('error', 'renderer.error', { stage: 'renderer', errorName: typeof value.errorName === 'string' ? value.errorName : undefined, outcome: 'failure' });
  });
  handle('queryDiagnostics', (query?: DiagnosticQuery) => diagnostics!.query(query));
  handle('diagnosticsText', (query?: DiagnosticQuery) => diagnostics!.exportText(query));
  handle('openDiagnosticsDir', async () => {
    const snapshot = diagnostics!.query({ limit: 1 });
    if (!snapshot.available) throw new Error(snapshot.message);
    const error = await shell.openPath(snapshot.directory); if (error) throw new Error('无法打开诊断日志目录。');
  });
  handle('exportDiagnostics', async (query?: DiagnosticQuery) => {
    const snapshot = diagnostics!.query({ limit: 1 });
    if (!snapshot.available) throw new Error(snapshot.message);
    const content = diagnostics!.exportText(query);
    const result = await dialog.showSaveDialog(window!, { title: '导出诊断日志', defaultPath: `modeldock-diagnostics-${new Date().toISOString().replace(/[:.]/g, '-')}.jsonl`, filters: [{ name: '诊断日志', extensions: ['jsonl'] }] });
    if (result.canceled || !result.filePath) return null;
    replacePrivateFile(result.filePath, content);
    recordDiagnostic('info', 'diagnostics.exported', { operation: 'exportDiagnostics' });
    return result.filePath;
  });
  handle('snapshot', () => ({ providers: store.listProviders(), models: store.listModels(), bindings: store.listBindings(),
    dataDir, version: app.getVersion() }));
  handle('getSettings', () => preferences.get());
  handle('saveSettings', async (patch: Partial<AppSettings>) => {
    const result = preferences.save(patch);
    nativeTheme.themeSource = result.settings.theme;
    window?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#19191c' : '#f8f9fb');
    return result;
  });
  handle('rendererReady', () => {
    presentation?.rendererDidPrepare();
  });
  handle('saveProvider', (input: ProviderInput) => {
    assertEditable();
    const provider = store.saveProvider(input);
    catalog.invalidate(provider.id); return provider;
  });
  handle('listProviderDuplicates', () => store.listProviderDuplicates());
  handle('mergeProviderDuplicates', (ids: string[], fingerprint: string) => {
    assertEditable();
    const result = store.mergeProviderDuplicates(ids, fingerprint);
    for (const id of [result.keptProviderId, ...result.removedProviderIds]) catalog.invalidate(id);
    return result;
  });
  handle('deleteProvider', async (id: string) => {
    if (!store.getProvider(id)) throw new Error('供应商不存在。');
    assertEditable(); providerRemovalPending = true;
    try {
      catalog.invalidate(id);
      await removeProviderAndSync(store, id, synchronizeTool);
    } finally { catalog.invalidate(id); providerRemovalPending = false; }
  });
  handle('saveModel', (input: ModelInput) => { assertEditable(); return store.saveModel(input); });
  handle('deleteModel', (id: string) => { assertEditable(); return store.deleteModel(id); });
  handle('saveBinding', (binding: ToolBinding) => {
    const id = toolId(binding.id), before = store.listBindings().find(value => value.id === id);
    assertEditable(id);
    store.saveBinding({ ...binding, id });
    if (before && !beforeToolSelections.has(id)) beforeToolSelections.set(id, structuredClone(before));
  });
  handle('toolSyncUndoStatus', (value: ToolId) => {
    const id = toolId(value);
    return undoManager.status(id);
  });
  handle('undoToolSync', async (value: ToolId) => {
    assertEditable();
    const id = toolId(value);
    toolRestorePending = true;
    const current = store.listBindings().find(binding => binding.id === id);
    const draftBefore = beforeToolSelections.get(id);
    let restoredDraft = false;
    try {
      // Pending choices have been saved, but their external write was cancelled by the renderer.
      if (draftBefore) { restoredDraft = true; store.restoreBindingSelection(draftBefore); }
      const target = await undoManager.undo(id); beforeToolSelections.delete(id); return target;
    } catch (error) {
      if (restoredDraft && current) {
        const latest = store.listBindings().find(binding => binding.id === id);
        const fields = ['enabled', 'mode', 'providerIds', 'modelIds', 'modelSelection', 'defaultModelId', 'vscodeSyncScope', 'copilotSyncScope', 'claudeDisableTelemetry'] as const;
        const selection = (binding: ToolBinding) => Object.fromEntries(fields.map(field => [field, binding[field]]));
        if (latest && draftBefore && isDeepStrictEqual(selection(latest), selection(draftBefore))) store.restoreBindingSelection(current);
      }
      throw error;
    }
    finally { toolRestorePending = false; }
  });
  handle('copyText', (value: unknown) => writeClipboardText(value, text => clipboard.writeText(text)));
  handle('copyProviderKey', (id: unknown) => writeClipboardText(providerApiKey(store, id), text => clipboard.writeText(text)));
  handle('revealProviderKey', (id: unknown) => providerApiKey(store, id));
  handle('copyConnectionKey', (tool: ToolId) => writeClipboardText(connectionKey(store, toolId(tool)), text => clipboard.writeText(text)));
  handle('previewConfig', (tool: ToolId) => buildConfig(store, toolId(tool), false, featureHome, paths));
  handle('exportConfig', async (tool: ToolId) => {
    const config = buildConfig(store, toolId(tool), true, featureHome, paths);
    const result = await dialog.showSaveDialog(window!, { defaultPath: config.filename });
    if (result.canceled || !result.filePath) return null;
    replacePrivateFile(result.filePath, config.content); return result.filePath;
  });
  handle('applyConfig', async (tool: ToolId) => { assertEditable(); return synchronizeTool(toolId(tool)); });
  handle('restoreOfficialConfig', async (value: ToolId) => {
    assertEditable();
    const id = toolId(value);
    toolRestorePending = true;
    try {
      const location = await restoreToolBinding(store, id, () =>
        restoreOfficialConfig(store, id, vsCodeAppData, join(dataDir, 'backups'), featureHome, paths));
      undoManager.clear(id); beforeToolSelections.delete(id);
      return location;
    } finally { toolRestorePending = false; }
  });
  handle('openDataDir', async () => { const error = await shell.openPath(dataDir); if (error) throw new Error(error); });
  handle('testProvider', (id: string, input?: ConnectionTestInput) => connectionTester.test(id, input));
  handle('discoverModels', (id: string) => catalog.discover(id));
  handle('previewModelParameters', (id: string, includeManufacturer?: boolean) => catalog.previewParameters(id, includeManufacturer));
  handle('applyModelParameters', (id: string, token: string, models: string[], replace: boolean) => {
    assertEditable();
    return catalog.applyParameters(id, token, models, replace);
  });
  handle('addDiscoveredModels', (id: string, selected: ModelSelection[]) => catalog.addSelectedWithRefresh(id, selected, assertEditable));
}

function initializeApplication() {
  app.on('second-instance', revealWindow);
  app.whenReady().then(async () => {
    if (process.platform === 'win32') app.setAppUserModelId('local.modeldock.desktop');
    dataDir = runtimeConfig.dataDir ?? app.getPath('userData');
    diagnostics = new DiagnosticsLog(dataDir);
    recordDiagnostic('info', 'app.start', { version: app.getVersion(), platform: process.platform as DiagnosticContext['platform'], runtimeMode: __MODELDOCK_RUNTIME_MODE__, stage: 'startup' });
    startupStage = 'store';
    store = await Store.create(dataDir, createVault(dataDir));
    startupStage = 'managers';
    const systemFetch = createSystemNetworkFetch(async (input, init) => {
      const startedAt = Date.now(), target = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
      const context: DiagnosticContext = { endpoint: target };
      try {
        if (__MODELDOCK_SMOKE_BUILD__) throw new Error('隔离测试禁止访问外部 API。');
        const response = await session.defaultSession.fetch(input instanceof URL ? input.href : input, init);
        const type = response.headers.get('content-type')?.toLowerCase();
        context.statusCode = response.status; context.durationMs = Date.now() - startedAt;
        context.contentType = type?.includes('json') ? 'json' : type?.includes('event-stream') ? 'sse' : type?.includes('html') ? 'html' : type ? 'other' : 'unknown';
        recordDiagnostic(response.ok ? 'info' : 'warn', 'network.response', context);
        return response;
      } catch (error) {
        recordDiagnostic('warn', 'network.failed', { ...context, ...describeError(error), durationMs: Date.now() - startedAt, outcome: 'network' });
        throw error;
      }
    });
    const featureHome = __MODELDOCK_SMOKE_BUILD__ ? join(dataDir, 'test-home') : app.getPath('home');
    let simulatedStartup = false;
    startupStage = 'preferences';
    preferences = new SettingsManager(store, { platform: process.platform, homeDir: featureHome,
      configHome: __MODELDOCK_SMOKE_BUILD__ ? join(featureHome, '.config') : process.env.XDG_CONFIG_HOME,
      execPath: __MODELDOCK_SMOKE_BUILD__ ? process.execPath : process.platform === 'linux' && process.env.APPIMAGE ? resolve(process.env.APPIMAGE) : process.platform === 'win32' && process.env.PORTABLE_EXECUTABLE_FILE ? resolve(process.env.PORTABLE_EXECUTABLE_FILE) : process.execPath,
      isPackaged: app.isPackaged,
      login: __MODELDOCK_SMOKE_BUILD__ ? { getLoginItemSettings: () => ({ openAtLogin: simulatedStartup }), setLoginItemSettings: value => { simulatedStartup = value.openAtLogin; } } : { getLoginItemSettings: value => app.getLoginItemSettings(value), setLoginItemSettings: value => app.setLoginItemSettings({ ...value, enabled: value.enabled ?? value.openAtLogin }) },
    });
    // 修改点：只迁移应用自己登记且未被修改的旧自启动项，不重放外部工具配置。
    try { preferences.migrateLinuxAutostart(); }
    catch { recordDiagnostic('warn', 'app.error', { stage: 'preferences', outcome: 'configuration' }); }
    nativeTheme.themeSource = preferences.get().settings.theme;
    const upstream = new ApiClient(store);
    catalog = new ModelCatalog(store, upstream, { fetch: systemFetch });
    connectionTester = new ConnectionTester(store, upstream, { fetch: systemFetch, diagnostics: recordDiagnostic });
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    registerIpc();
    Menu.setApplicationMenu(null);
    if (!__MODELDOCK_SMOKE_BUILD__) {
      tray = new Tray(getAppIcon(true));
      tray.setToolTip('ModelDock · 模型坞');
      tray.setContextMenu(Menu.buildFromTemplate([
        { label: '打开 ModelDock', click: revealWindow },
        { type: 'separator' }, { label: '退出', click: () => { quitting = true; app.quit(); } },
      ]));
      tray.on('click', revealWindow);
    }
    startupStage = 'window';
    await createWindow();
    recordDiagnostic('info', 'app.ready', { version: app.getVersion(), stage: 'window' });
  }).catch(error => {
    recordDiagnostic('error', 'app.start_failed', { ...describeError(error), stage: startupStage, outcome: 'failure' });
    if (__MODELDOCK_SMOKE_BUILD__) writeFileSync(join(runtimeConfig.smoke!.outputDir, 'electron-smoke-error.txt'), String(error));
    else dialog.showErrorBox('ModelDock 启动失败', String(error));
    quitting = true; app.quit();
  });
  app.on('before-quit', () => {
    if (shutdownComplete) return;
    quitting = true;
    shutdownComplete = true;
    recordDiagnostic('info', 'app.exit', { stage: 'shutdown' });
    store?.close();
  });
  app.on('activate', () => { if (window) revealWindow(); else if (store) void createWindow(true); });
  app.on('window-all-closed', () => { if (!tray) app.quit(); });
}

// 修改点：Linux 先取得内核级启动守卫，再进入原生锁和数据库/托盘初始化。
// 二次启动只向已有实例请求显示窗口，不能在原生锁尚未就绪时创建第二份应用。
void (async () => {
  const guard = !__MODELDOCK_SMOKE_BUILD__ && process.platform === 'linux'
    ? await acquireLinuxInstanceGuard(app.getPath('userData'), revealWindow) : undefined;
  if (guard === null) { app.quit(); return; }
  if (!__MODELDOCK_SMOKE_BUILD__ && !app.requestSingleInstanceLock()) {
    guard?.close(); app.quit(); return;
  }
  // Store 完成 before-quit 清理后才释放；异常退出由内核自动回收。
  app.once('will-quit', () => guard?.close());
  initializeApplication();
})().catch(() => {
  dialog.showErrorBox('ModelDock 启动失败', '无法确认应用实例状态，请稍后重新启动 ModelDock。');
  app.exit(1);
});

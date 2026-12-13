/** 修改点：诊断日志只接受固定事件、固定文案及明确的安全元数据。 */
export const DIAGNOSTIC_MESSAGES = {
  'app.start_failed': '应用启动失败。',
  'app.exit': '应用正在退出。',
  'app.cleanup_failed': '本地资源清理失败，继续退出应用。',
  'renderer.load_failed': '界面加载失败。',
  'renderer.crashed': '界面进程意外退出。',
  'renderer.unresponsive': '界面暂时没有响应。',
  'renderer.recovered': '界面已恢复响应。',
  'operation.started': '操作开始执行。',
  'operation.succeeded': '操作执行完成。',
  'operation.failed': '操作执行失败。',
  'network.response': '上游网络请求收到响应。',
  'network.failed': '上游网络请求失败。',
  'connection.response': '模型测试收到上游响应。',
  'connection.result': '模型连通性测试完成。',
  'models.discovery': '模型发现操作完成。',
  'runtime.uncaught_exception': '应用发生未捕获异常。',
  'runtime.unhandled_rejection': '应用发生未处理异步错误。',
  'diagnostics.exported': '诊断日志导出完成。',
  'app.start': '应用开始启动。',
  'app.ready': '应用启动完成。',
  'app.stop': '应用正在退出。',
  'app.error': '应用发生运行错误。',
  'renderer.error': '界面发生运行错误。',
  'provider.save': '供应商配置已保存。',
  'provider.delete': '供应商配置已删除。',
  'provider.test': '供应商连通性测试完成。',
  'provider.models': '供应商模型列表获取完成。',
  'config.preview': '工具配置预览完成。',
  'config.apply': '工具配置应用完成。',
  'config.restore': '工具配置恢复完成。',
  'diagnostics.export': '诊断日志导出完成。',
} as const;
export type DiagnosticEvent = keyof typeof DIAGNOSTIC_MESSAGES;
export type DiagnosticMessage = (typeof DIAGNOSTIC_MESSAGES)[DiagnosticEvent];
export type DiagnosticLevel = 'info' | 'warn' | 'error';
export const DIAGNOSTIC_OPERATIONS = [
  'snapshot', 'saveProvider', 'deleteProvider', 'listProviderDuplicates', 'mergeProviderDuplicates',
  'saveModel', 'deleteModel', 'saveBinding', 'testProvider', 'discoverModels', 'addDiscoveredModels',
  'previewModelParameters', 'applyModelParameters', 'previewConfig', 'exportConfig', 'applyConfig',
  'toolSyncUndoStatus', 'undoToolSync', 'restoreOfficialConfig', 'openDataDir', 'getSettings',
  'saveSettings', 'rendererReady', 'queryDiagnostics', 'diagnosticsText', 'exportDiagnostics', 'openDiagnosticsDir',
] as const satisfies readonly (keyof import('./types').ModelDockApi)[];
export type DiagnosticOperation = (typeof DIAGNOSTIC_OPERATIONS)[number];
export const DIAGNOSTIC_OUTCOMES = ['success', 'failure', 'cancelled', 'skipped', 'model-required', 'configuration', 'authentication', 'permission', 'model', 'rate-limit', 'upstream', 'network', 'timeout', 'invalid-response', 'missing-credentials', 'unsupported', 'invalid-provider', 'region', 'denied', 'blocked', 'unavailable', 'crashed', 'oom', 'killed', 'launch-failed', 'clean-exit'] as const;
export type DiagnosticOutcome = (typeof DIAGNOSTIC_OUTCOMES)[number];
export const DIAGNOSTIC_STAGES = ['startup', 'shutdown', 'store', 'vault', 'window', 'renderer', 'provider', 'model-list', 'inference', 'configuration', 'diagnostics', 'discovery', 'storage', 'preferences', 'managers', 'runtime', 'model-inference', 'model-catalog'] as const;
export type DiagnosticStage = (typeof DIAGNOSTIC_STAGES)[number];
export interface DiagnosticErrorDescription { errorName?: string; networkCode?: string; projectFrames?: string[] }
export interface DiagnosticContext extends DiagnosticErrorDescription {
  operation?: DiagnosticOperation;
  traceId?: string;
  version?: string;
  platform?: 'linux' | 'win32' | 'darwin';
  runtimeMode?: 'production' | 'development' | 'smoke';
  modelCount?: number;
  providerId?: string;
  modelId?: string;
  toolId?: import('./types').ToolId;
  statusCode?: number;
  durationMs?: number;
  outcome?: DiagnosticOutcome;
  stage?: DiagnosticStage;
  endpoint?: string;
  exitCode?: number;
  wireApi?: 'chat-completions' | 'responses' | 'anthropic-messages' | 'messages';
  responseStatus?: 'completed' | 'incomplete' | 'failed' | 'in_progress' | 'unknown';
  incompleteReason?: 'max_output_tokens' | 'content_filter' | 'missing' | 'unknown';
  contentType?: 'json' | 'sse' | 'html' | 'other' | 'unknown';
  responseBytes?: number;
  outputItems?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  hasOutputText?: boolean;
  hasReasoning?: boolean;
}
export interface DiagnosticEntry {
  timestamp: string;
  sessionId: string;
  entryId: string;
  level: DiagnosticLevel;
  event: DiagnosticEvent;
  message: DiagnosticMessage;
  context: DiagnosticContext;
}
export interface DiagnosticQuery { level?: DiagnosticLevel; search?: string; limit?: number }
export interface DiagnosticSnapshot {
  entries: DiagnosticEntry[];
  directory: string;
  available: boolean;
  message: string;
  /** 文件总数，包含当前 diagnostics.jsonl。 */
  retention: number;
  maxFileBytes: number;
}

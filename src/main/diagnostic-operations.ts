import type { ModelDockApi } from '../shared/types';
import { DIAGNOSTIC_OPERATIONS, DIAGNOSTIC_OUTCOMES, type DiagnosticContext, type DiagnosticEvent, type DiagnosticLevel, type DiagnosticOperation, type DiagnosticOutcome } from '../shared/diagnostic-types';

// 修改点：只从操作结果挑选诊断字段，禁止把 IPC 参数、任意错误文案或返回正文交给日志。
import { activeToolIds } from '../shared/tool-categories';
const ignored = new Set(['reportRendererError', 'queryDiagnostics', 'diagnosticsText', 'exportDiagnostics', 'openDiagnosticsDir', 'copyText', 'copyConnectionKey', 'copyProviderKey', 'revealProviderKey']);
const quiet = new Set(['toolSyncUndoStatus', 'snapshot', 'getSettings', 'rendererReady', 'listProviderDuplicates']);
const providerIdOperations = new Set(['deleteProvider', 'testProvider', 'discoverModels', 'addDiscoveredModels', 'previewModelParameters', 'applyModelParameters']);
const toolIdOperations = new Set(['previewConfig', 'exportConfig', 'applyConfig', 'restoreOfficialConfig', 'toolSyncUndoStatus', 'undoToolSync']);
const operations = new Set<string>(DIAGNOSTIC_OPERATIONS);
const tools = new Set<string>(activeToolIds);
const outcomes = new Set<string>(DIAGNOSTIC_OUTCOMES);
const events: Partial<Record<keyof ModelDockApi, DiagnosticEvent>> = {
  saveProvider: 'provider.save', deleteProvider: 'provider.delete', testProvider: 'connection.result', discoverModels: 'models.discovery',
  previewConfig: 'config.preview', applyConfig: 'config.apply', restoreOfficialConfig: 'config.restore',
  undoToolSync: 'config.restore',
};
function object(value: unknown): Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}; }
function id(value: unknown): string | undefined { return typeof value === 'string' && /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|openai|anthropic|deepseek|volcengine-agent|volcengine-token|qwen-token)$/i.test(value) ? value : undefined; }
function outcome(value: unknown): DiagnosticOutcome { return (typeof value === 'string' && outcomes.has(value) ? value : 'failure') as DiagnosticOutcome; }
export function ignoresDiagnosticOperation(name: string): boolean { return ignored.has(name); }
export function isQuietDiagnosticOperation(name: string): boolean { return quiet.has(name); }
export function diagnosticOperationContext(name: keyof ModelDockApi, args: readonly unknown[]): DiagnosticContext {
  if (!operations.has(name)) return {};
  const context: DiagnosticContext = { operation: name as DiagnosticOperation };
  if (providerIdOperations.has(name)) context.providerId = id(args[0]);
  if (toolIdOperations.has(name) && typeof args[0] === 'string' && tools.has(args[0])) context.toolId = args[0] as DiagnosticContext['toolId'];
  if (name === 'testProvider') context.modelId = id(object(args[1]).modelId);
  if (name === 'saveProvider') context.providerId = id(object(args[0]).id);
  if (name === 'saveModel') { context.providerId = id(object(args[0]).providerId); context.modelId = id(object(args[0]).id); }
  if (name === 'saveBinding') {
    const tool = object(args[0]).id;
    if (typeof tool === 'string' && tools.has(tool)) context.toolId = tool as DiagnosticContext['toolId'];
  }
  return context;
}
export interface OperationDiagnostic { level: DiagnosticLevel; event: DiagnosticEvent; context: DiagnosticContext }
export function diagnosticOperationResult(name: keyof ModelDockApi, args: readonly unknown[], result: unknown, durationMs: number): OperationDiagnostic | undefined {
  if (ignored.has(name) || !operations.has(name)) return;
  const data = object(result), context = diagnosticOperationContext(name, args);
  context.durationMs = Math.max(0, Math.round(durationMs));
  if (Number.isInteger(data.statusCode) && Number(data.statusCode) >= 100 && Number(data.statusCode) <= 599) context.statusCode = Number(data.statusCode);
  if (name === 'saveProvider') context.providerId = id(data.id);
  if (name === 'saveModel') context.modelId = id(data.id);
  if (name === 'testProvider') {
    if (data.wireApi === 'chat-completions' || data.wireApi === 'responses' || data.wireApi === 'messages') context.wireApi = data.wireApi;
    context.outcome = data.ok === true ? 'success' : outcome(data.outcome);
    return { level: data.ok === true ? 'info' : 'warn', event: 'connection.result', context };
  }
  if (name === 'discoverModels') {
    context.outcome = data.ok === true ? 'success' : outcome(data.errorCategory);
    if (Array.isArray(data.models)) context.modelCount = data.models.length;
    return { level: data.ok === true ? 'info' : 'warn', event: 'models.discovery', context };
  }
  if (quiet.has(name)) return;
  const failed = data.ok === false || data.state === 'error';
  context.outcome = failed ? outcome(data.outcome ?? data.errorCategory ?? data.category) : 'success';
  return { level: failed ? 'warn' : 'info', event: events[name] ?? 'operation.succeeded', context };
}

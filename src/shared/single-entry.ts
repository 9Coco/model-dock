import type { Model, Provider, ToolId } from './types';
import { supportsMultipleSources } from './tool-capabilities';
import { claudeModelsForProvider, nativeClaudeBaseUrl } from './claude';
import { openAiBaseUrl } from './openai-endpoint';

export function isSingleEntryTool(tool: ToolId): boolean { return !supportsMultipleSources(tool); }
export function directModelsForProvider(tool: ToolId, provider: Provider, models: readonly Model[]): Model[] {
  if (!provider.enabled || provider.kind !== 'openai-compatible') return [];
  const available = models.filter(model => model.enabled && model.providerId === provider.id);
  if (tool === 'claude-code') return claudeModelsForProvider(provider, available);
  if (tool === 'vscode' || tool === 'copilot-cli') return available.filter(model => model.wireApi === 'messages' || openAiBaseUrl(provider.baseUrl));
  if (!openAiBaseUrl(provider.baseUrl)) return [];
  if (tool === 'codex') return available.filter(model => model.wireApi === 'responses');
  return available.filter(model => model.wireApi !== 'messages');
}
export function nativeDirectBaseUrl(tool: ToolId, provider: Provider, models: readonly Model[]): string | undefined {
  if (provider.kind !== 'openai-compatible' || !provider.enabled || !models.length) return;
  const eligible = new Set(directModelsForProvider(tool, provider, models).map(model => model.id));
  if (models.some(model => !eligible.has(model.id))) return;
  if (tool === 'claude-code') return nativeClaudeBaseUrl(provider) ?? provider.baseUrl.replace(/\/+$/, '');
  return openAiBaseUrl(provider.baseUrl);
}

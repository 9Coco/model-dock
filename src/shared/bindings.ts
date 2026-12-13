import type { Model, Provider, ToolBinding } from './types';
import { directModelsForProvider, isSingleEntryTool } from './single-entry';
import { isActiveToolId } from './tool-categories';

export interface BindingConnectionGroup {
  connection: 'direct-api';
  providerIds: string[];
  modelIds: string[];
}
export interface BindingConnectionPolicy {
  kind: 'direct' | 'native';
  groups: BindingConnectionGroup[];
}

/** An explicit empty filter stays empty. A legacy list without provider IDs
 * is always an exact model selection, even when the source adds models. */
export function resolveBindingModels(binding: ToolBinding, models: Model[], providers?: Provider[]): Model[] {
  if (!isActiveToolId(binding.id) || !binding.enabled || binding.mode && binding.mode !== 'direct') return [];
  const selected = new Set(binding.modelIds);
  const exact = !binding.providerIds || binding.modelSelection === 'selected' || !binding.modelSelection && selected.size > 0;
  const sources = new Set(binding.providerIds ?? models.filter(model => selected.has(model.id)).map(model => model.providerId));
  if (isSingleEntryTool(binding.id) && sources.size > 1) return [];
  const eligible = providers && new Set(providers.filter(provider => sources.has(provider.id))
    .flatMap(provider => directModelsForProvider(binding.id, provider, models).map(model => model.id)));
  return models.filter(model => model.enabled && sources.has(model.providerId) && (!exact || selected.has(model.id))
    && (eligible ? eligible.has(model.id) : binding.id === 'codex' ? model.wireApi === 'responses'
      : model.wireApi !== 'messages' || ['vscode', 'copilot-cli', 'claude-code'].includes(binding.id)));
}

export function bindingConnectionPolicy(binding: ToolBinding, models: Model[], providers?: Provider[]): BindingConnectionPolicy {
  const single = isSingleEntryTool(binding.id);
  const resolved = resolveBindingModels(binding, models, providers);
  const ids = [...new Set(binding.providerIds ?? resolved.map(model => model.providerId))];
  if (binding.enabled && single && ids.length > 1) throw new Error('单供应商模式必须只选择一个来源。');
  const groups = ids.flatMap(providerId => {
    const modelIds = resolved.filter(model => model.providerId === providerId).map(model => model.id);
    return modelIds.length ? [{ connection: 'direct-api' as const, providerIds: [providerId], modelIds }] : [];
  });
  return { kind: single ? 'direct' : 'native', groups };
}

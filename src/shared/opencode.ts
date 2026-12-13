import type { ToolId } from './types';

/** Both OpenCode clients support independent native provider entries. */
export function isOpenCodeTool(tool: ToolId): tool is 'opencode' | 'opencode-desktop' {
  return tool === 'opencode' || tool === 'opencode-desktop';
}

/** Includes the old single-provider ID for explicit migration and cleanup. */
export function ownsOpenCodeProvider(id: string): boolean {
  return id === 'modeldock' || id.startsWith('modeldock-');
}

/** OpenCode 2.x accepts either provider/model#variant or { providerID, model }. */
function staleSelection(value: unknown, available: Record<string, { models: object }>): boolean {
  let provider: string, model: string;
  if (typeof value === 'string') {
    const split = value.indexOf('/');
    if (split < 1) return false;
    provider = value.slice(0, split);
    model = value.slice(split + 1);
  } else {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const selection = value as Record<string, unknown>;
    if (typeof selection.providerID !== 'string' || typeof selection.model !== 'string') return false;
    provider = selection.providerID;
    model = selection.model;
  }
  return ownsOpenCodeProvider(provider) && !Object.hasOwn(available[provider]?.models ?? {}, model.split('#', 1)[0]);
}

/** Return only dangling references to our own sources. Keep other fields in
 * agent and command records, including overrides with a valid model variant. */
export function staleOpenCodePaths(current: Record<string, unknown>, available: Record<string, { models: object }> = {}): string[][] {
  const paths = ['model', 'small_model'].filter(key => staleSelection(current[key], available)).map(key => [key]);
  for (const section of ['agent', 'command']) {
    const entries = current[section];
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) continue;
    for (const [name, entry] of Object.entries(entries)) {
      if (entry && typeof entry === 'object' && staleSelection(entry.model, available)) paths.push([section, name, 'model']);
    }
  }
  return paths;
}

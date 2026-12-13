import type { Model, Provider } from './types';
import { openCodeApiBase } from './presets';

/** 修改点：官方套餐的两种协议使用不同入口，但共享同一供应商与 API Key。
 * 只匹配明确的域名/完整路径，不能凭预设名把用户的自定义服务重定向到官方。
 */
const officialEndpoints: Record<string, readonly [string, string][]> = {
  deepseek: [
    ['https://api.deepseek.com', 'https://api.deepseek.com/anthropic'],
    ['https://api.deepseek.com/v1', 'https://api.deepseek.com/anthropic'],
  ],
  'volcengine-agent': [['https://ark.cn-beijing.volces.com/api/plan/v3', 'https://ark.cn-beijing.volces.com/api/plan']],
  'volcengine-token': [['https://ark.cn-beijing.volces.com/api/coding/v3', 'https://ark.cn-beijing.volces.com/api/coding']],
  'qwen-token': [
    ['https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.cn-beijing.maas.aliyuncs.com/apps/anthropic'],
    ['https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1', 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic'],
    ['https://coding.dashscope.aliyuncs.com/v1', 'https://coding.dashscope.aliyuncs.com/apps/anthropic'],
    ['https://coding-intl.dashscope.aliyuncs.com/v1', 'https://coding-intl.dashscope.aliyuncs.com/apps/anthropic'],
  ],
};
function canonical(value: string): string | undefined {
  try { const url = new URL(value); if (url.username || url.password || url.search || url.hash) return; return url.href.replace(/\/+$/, ''); } catch { return; }
}
export function nativeClaudeBaseUrl(provider: Provider): string | undefined {
  if (provider.kind !== 'openai-compatible') return;
  if (provider.claudeBaseUrl?.trim()) return provider.claudeBaseUrl.trim();
  const consoleBase = openCodeApiBase(provider);
  if (consoleBase) return consoleBase + '/anthropic';
  if (provider.presetId === 'anthropic') return provider.baseUrl;
  const source = canonical(provider.baseUrl);
  return officialEndpoints[provider.presetId ?? '']?.find(([base]) => canonical(base) === source)?.[1];
}
export function claudeModelsForProvider(provider: Provider, models: readonly Model[]): Model[] {
  // OpenCode publishes a separate, disjoint Messages catalog.
  const native = !openCodeApiBase(provider) && nativeClaudeBaseUrl(provider);
  return models.filter(model => model.providerId === provider.id && model.enabled && (native || model.wireApi === 'messages'));
}

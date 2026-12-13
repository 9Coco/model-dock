import type { ProviderPreset } from './types';

/** Provider templates set connection defaults, never entitlement or a fake catalog. */
export const providerPresets: ProviderPreset[] = [
  { id: 'openai', name: 'OpenAI 官方 API', category: 'api', kind: 'openai-compatible', baseUrl: 'https://api.openai.com/v1', defaultWireApi: 'responses',
    note: '使用 OpenAI 平台 API Key 和 API 额度；默认 Responses，也可为兼容模型选择 Chat Completions。获取模型列表后选择需要的模型，实际可用性以账号权限和调用结果为准。', docsUrl: 'https://developers.openai.com/api/docs/quickstart' },
  { id: 'gemini', name: 'Google Gemini API', category: 'api', kind: 'openai-compatible', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', defaultWireApi: 'chat-completions',
    note: '使用 Google AI Studio 的 Gemini API Key，通过 Google 官方 OpenAI 兼容接口调用 Chat Completions。', docsUrl: 'https://ai.google.dev/gemini-api/docs/openai' },
  { id: 'opencode', name: 'OpenCode API', category: 'api', kind: 'openai-compatible', baseUrl: 'https://opencode.ai/inference/openai/v1', defaultWireApi: 'chat-completions',
    note: '填写 OpenCode Console API Key。按目录提供 Chat Completions、Responses 和 Messages 模型。免费模型仅限 OpenCode 客户端。', docsUrl: 'https://opencode.ai/docs/console/api/inference/' },
  { id: 'opencode-go', name: 'OpenCode Go API', category: 'api', kind: 'openai-compatible', baseUrl: 'https://opencode.ai/inference/go/openai/v1', defaultWireApi: 'chat-completions',
    note: '使用已开通 Go 的工作区 API Key，从 Go 专属目录选择兼容模型。', docsUrl: 'https://opencode.ai/docs/console/go/' },
  { id: 'anthropic', name: 'Anthropic / Claude 兼容 API', category: 'api', kind: 'openai-compatible', baseUrl: 'https://api.anthropic.com', defaultWireApi: 'messages',
    note: '使用 Anthropic Messages 接口；第三方中转请填写其兼容接口基址和 API Key，不能使用仅支持 OpenAI 的地址。', docsUrl: 'https://code.claude.com/docs/en/llm-gateway-connect' },
  { id: 'deepseek', name: 'DeepSeek', category: 'api', kind: 'openai-compatible', baseUrl: 'https://api.deepseek.com', defaultWireApi: 'responses',
    note: '使用 DeepSeek 开放平台 API Key。模型以账号实际权限和调用结果为准。', docsUrl: 'https://api-docs.deepseek.com/' },
  { id: 'volcengine-agent', name: '火山 Agent Plan', category: 'api', kind: 'openai-compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3', defaultWireApi: 'responses',
    note: 'Agent Plan 专属地址及专属 Key；不要混用按量 API 或其他套餐地址。', docsUrl: 'https://docs.volcengine.com/docs/ark/agent-plan-personal-get-started' },
  { id: 'volcengine-token', name: '火山 Coding Plan', category: 'api', kind: 'openai-compatible', baseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3', defaultWireApi: 'responses',
    note: '对应你所说的火山 Token 编程套餐，使用 Coding Plan 专属地址和套餐账号的方舟 API Key；不要混用 Agent Plan 的凭据或按量调用地址。', docsUrl: 'https://docs.volcengine.com/docs/ark/coding-plan-personal-ai-other-tools?lang=zh' },
  { id: 'qwen-token', name: '千问 Token Plan', category: 'api', kind: 'openai-compatible', baseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', defaultWireApi: 'chat-completions',
    note: '默认中国北京 Token Plan 个人/团队端点，使用套餐专属 Key；国际地区需改为控制台对应地址。', docsUrl: 'https://help.aliyun.com/zh/model-studio/token-plan-personal-quick-start' },
  { id: 'custom', name: '自定义 API', category: 'api', kind: 'openai-compatible', baseUrl: '', defaultWireApi: 'chat-completions', note: '填写兼容接口地址、密钥，再发现或添加实际模型，并选择对应的调用协议。', docsUrl: '' },
];
export function openCodeApiBase(provider: { presetId?: string; baseUrl: string }): string | undefined {
  if (provider.presetId !== 'opencode' && provider.presetId !== 'opencode-go') return;
  const preset = presetById(provider.presetId);
  if (preset && preset.baseUrl === provider.baseUrl.replace(/\/+$/, '')) return preset.baseUrl.slice(0, -'/openai/v1'.length);
}

export function presetById(id: string | undefined) { return providerPresets.find(preset => preset.id === id); }

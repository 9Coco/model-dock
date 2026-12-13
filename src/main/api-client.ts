import { normalizeApiKey } from './credentials';
import type { Provider, ProviderSecret } from '../shared/types';
import { openCodeApiBase } from '../shared/presets';
import { nativeClaudeBaseUrl } from '../shared/claude';
import { anthropicEndpoint } from './anthropic-endpoint';
import type { Store } from './store';

export interface PreparedUpstream {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

export function upstreamEndpoint(baseUrl: string, path: string): string {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('请填写有效的 API 地址'); }
  const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.hash || url.search) {
    throw new Error('API 地址必须使用 HTTPS，或本机 HTTP 回环地址，且不能包含凭据、查询或片段');
  }
  const route = path.replace(/^\/v1\//, '/');
  if (!['/models', '/responses', '/chat/completions'].includes(route)) throw new Error('此版本不支持该 API 路由');
  const prefix = url.pathname.replace(/\/+$/, '');
  url.pathname = `${prefix}${route}`;
  return url.toString();
}


/** Console's public directory is separate from its protocol-specific bases.
 * Never let a preset redirect a custom URL (or its credentials) to a vendor. */
export function openCodeDirectory(provider: Provider): string | undefined {
  const base = openCodeApiBase(provider);
  return base && base + '/v1/models';
}

export function modelCatalogEndpoint(provider: Provider): string {
  if (provider.presetId === 'anthropic') return anthropicEndpoint(provider.baseUrl, '/models');
  return openCodeDirectory(provider) ?? upstreamEndpoint(provider.baseUrl, '/models');
}

/** Only model discovery and explicit connection tests originate in this app. */
export class ApiClient {
  constructor(private readonly store: Pick<Store, 'getProvider' | 'getSecret'>) {}

  async prepareRequest(provider: Provider, path: string, body: Record<string, unknown>): Promise<PreparedUpstream> {
    const current = this.store.getProvider(provider.id);
    if (provider.kind !== 'openai-compatible' || !current || current.baseUrl !== provider.baseUrl || current.presetId !== provider.presetId
      || current.claudeBaseUrl !== provider.claudeBaseUrl || current.messagesAuth !== provider.messagesAuth) {
      throw new Error('供应商已更改，请刷新后重试。');
    }
    return prepareUpstream(current, this.store.getSecret(provider.id) ?? {}, path, body);
  }
}

export function prepareUpstream(provider: Provider, secret: ProviderSecret, path: string, body: Record<string, unknown>): PreparedUpstream {
  const key = secret.apiKey && normalizeApiKey(secret.apiKey);
  if (!key || /\s/.test(key)) throw new Error('请先保存有效的 API Key。');
  const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json' };
  const messages = path === '/v1/messages' || path === '/v1/models';
  if (messages) headers['anthropic-version'] = '2023-06-01';
  if (messages && provider.messagesAuth === 'api-key') headers['x-api-key'] = key;
  else headers.Authorization = 'Bearer ' + key;
  const url = path === '/v1/messages' ? anthropicEndpoint(nativeClaudeBaseUrl(provider) ?? provider.baseUrl, '/messages')
    : path === '/v1/models' ? anthropicEndpoint(provider.baseUrl, '/models')
    : path === '/models' ? modelCatalogEndpoint(provider) : upstreamEndpoint(provider.baseUrl, path);
  return { url, headers, body };
}

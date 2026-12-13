import type { Store } from './store';

/** Explicit UI reveal/copy only. Never return subscription authorization material. */
export function providerApiKey(store: Pick<Store, 'getProvider' | 'getSecret'>, id: unknown): string {
  if (typeof id !== 'string' || !id || id.length > 200 || /[\r\n\0]/.test(id)) throw new Error('供应商标识无效。');
  const provider = store.getProvider(id);
  if (!provider) throw new Error('供应商不存在。');
  let key: string | undefined;
  try { key = store.getSecret(id)?.apiKey; }
  catch { throw new Error('无法读取已保存的 API Key。'); }
  if (!key) throw new Error('此供应商尚未保存 API Key。');
  return key;
}

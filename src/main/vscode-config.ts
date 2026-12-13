import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { isIP } from 'node:net';
import { parseTree, getNodeValue, modify, type ParseError } from 'jsonc-parser';
import { editJsonc } from './jsonc-edit';
import { recoverConfigJournal, transactConfigFiles, type ConfigFileChange } from './config-journal';
import { privatePathIdentity, replacePrivateFile } from './private-file';
import { writeVsCodeModelFile } from './vscode-model-file';

export interface VsCodeHistoryStore {
  getManagedState<T>(key: string, fallback: T): T;
  setManagedState(key: string, value: unknown): void;
  createManagedBackup(kind: string, value: unknown): string;
}
export interface VsCodeConfigOptions {
  /** Private transaction seams; never accepted from the renderer. */
  beforeCommit?: () => void;
  afterFileCommit?: (index: number, path: string) => void;
}
interface VsCodeProxyValue { present: boolean; value?: string }
interface History { version: 1; modelsPath: string; settingsPath: string; settingsCreated?: boolean; proxyOverride?: true; proxy?: { before: VsCodeProxyValue; applied: VsCodeProxyValue } }
const formattingOptions = { insertSpaces: true, tabSize: 2 };
const maximumFileSize = 2 * 1024 * 1024;
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);

export function vsCodeConfigTargets(appData: string) {
  const directory = join(appData, 'Code', 'User');
  return { modelsPath: join(directory, 'chatLanguageModels.json'), settingsPath: join(directory, 'settings.json') };
}
export function vsCodeHistoryKey(modelsPath: string): string {
  return `tool-config:vscode:${createHash('sha256').update(privatePathIdentity(modelsPath)).digest('hex')}`;
}
function read(path: string): string | null {
  for (let current = dirname(resolve(path)); ; current = dirname(current)) {
    try { const info = lstatSync(current); if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('VS Code 配置目录含链接或不是目录。'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    if (dirname(current) === current) break;
  }
  try {
    const info = lstatSync(path);
    if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1 || info.size > maximumFileSize) throw new Error('VS Code 配置文件类型或大小不受支持。');
    return readFileSync(path, 'utf8');
  } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function settings(text: string | null): Record<string, unknown> {
  if (text === null) return {};
  const errors: ParseError[] = [], tree = parseTree(text, errors, { allowTrailingComma: true });
  if (errors.length || tree?.type !== 'object') throw new Error('VS Code settings.json 格式无效，未修改配置。');
  const names = (tree.children ?? []).map(node => node.children?.[0]?.value);
  for (const key of ['http.proxy', 'http.proxySupport']) {
    if (names.filter(name => name === key).length > 1) throw new Error('VS Code 代理设置包含重复字段，未修改配置。');
  }
  const value = getNodeValue(tree) as Record<string, unknown>;
  if (value['http.proxy'] !== undefined && typeof value['http.proxy'] !== 'string'
    || value['http.proxySupport'] !== undefined && typeof value['http.proxySupport'] !== 'string') {
    throw new Error('VS Code 代理设置格式无效，未修改配置。');
  }
  return value;
}
function proxyValue(value: Record<string, unknown>): VsCodeProxyValue {
  return Object.hasOwn(value, 'http.proxy') ? { present: true, value: value['http.proxy'] as string } : { present: false };
}
function equal(a: VsCodeProxyValue, b: VsCodeProxyValue): boolean { return a.present === b.present && a.value === b.value; }
function readVsCodeProxyValue(text: string | null): VsCodeProxyValue {
  return proxyValue(settings(text));
}
function setVsCodeProxyValue(text: string | null, next: VsCodeProxyValue, removeEmptyFile = false): string | null {
  const input = text ?? '{}';
  if (equal(readVsCodeProxyValue(text), next)) return text;
  const output = editJsonc(input, modify(input, ['http.proxy'], next.present ? next.value : undefined, {
    formattingOptions: { ...formattingOptions, eol: input.includes('\r\n') ? '\r\n' : '\n' },
  }));
  return removeEmptyFile && /^\s*\{\s*\}\s*$/.test(output) ? null : output;
}
function validValue(value: unknown): value is VsCodeProxyValue {
  return object(value) && typeof value.present === 'boolean' && Object.keys(value).every(key => ['present', 'value'].includes(key))
    && (value.present ? typeof value.value === 'string' : value.value === undefined);
}
function history(value: unknown, modelsPath: string, settingsPath: string): History | null {
  if (value === null) return null;
  if (!object(value) || value.version !== 1 || value.modelsPath !== modelsPath || value.settingsPath !== settingsPath
    || value.settingsCreated !== undefined && typeof value.settingsCreated !== 'boolean'
    || value.proxyOverride !== undefined && value.proxyOverride !== true
    || value.proxy !== undefined && (!object(value.proxy) || !validValue(value.proxy.before) || !validValue(value.proxy.applied)
      || !value.proxy.applied.present || !localHttpProxy(value.proxy.applied.value!))) {
    throw new Error('VS Code 配置恢复记录无效，未修改配置。');
  }
  return value as unknown as History;
}
export { history as validateVsCodeHistory };
/** Validate a legacy ownership record only. New syncs never select or install a proxy. */
function localHttpProxy(text: string): string | undefined {
  try {
    const url = new URL(text), port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/'
      || !['localhost', '::1'].includes(host) && !(isIP(host) === 4 && host.startsWith('127.'))
      || port < 1 || port > 65535) return;
    return `${url.protocol}//${url.hostname}:${port}`;
  } catch { return; }
}
export function recoverVsCodeConfig(store: VsCodeHistoryStore, appData: string): void {
  const { modelsPath, settingsPath } = vsCodeConfigTargets(appData), key = vsCodeHistoryKey(modelsPath);
  const value = store.getManagedState<unknown>(key, null);
  let paths = [modelsPath, settingsPath];
  if (object(value) && value.modeldockPending === 1 && Array.isArray(value.files) && value.files.length === 1) {
    paths = [value.files[0]?.path === settingsPath ? settingsPath : modelsPath];
  }
  recoverConfigJournal(store, key, paths, value => history(value, modelsPath, settingsPath), read, replacePrivateFile);
}
/** Model JSONC has already been merged and validated by the existing adapter. */
export function applyVsCodeFiles(store: VsCodeHistoryStore, appData: string, originalModels: string | null, outputModels: string | null, options: VsCodeConfigOptions = {}): string {
  const { modelsPath, settingsPath } = vsCodeConfigTargets(appData), key = vsCodeHistoryKey(modelsPath);
  const saved = history(store.getManagedState(key, null), modelsPath, settingsPath);
  if (!saved) return writeVsCodeModelFile(store, modelsPath, originalModels, outputModels, options.beforeCommit);
  const files: ConfigFileChange[] = [{ path: modelsPath, before: originalModels, after: outputModels }];
  // One-time release on explicit synchronization or restoration. A user or
  // external proxy manager changing the setting (even clearing it) wins.
  if (saved.proxy && !saved.proxyOverride) {
    const before = read(settingsPath);
    if (equal(readVsCodeProxyValue(before), saved.proxy.applied)) {
      const after = setVsCodeProxyValue(before, saved.proxy.before, saved.settingsCreated);
      settings(after);
      files.push({ path: settingsPath, before, after });
    }
  }
  transactConfigFiles({ store, key, kind: 'vscode-config', before: saved, after: null,
    files, read, write: replacePrivateFile, beforeCommit: options.beforeCommit, afterFileCommit: options.afterFileCommit });
  return modelsPath;
}

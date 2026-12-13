import { afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parse as parseJsonc } from 'jsonc-parser';
import { applyVsCodeFiles, vsCodeConfigTargets, vsCodeHistoryKey, type VsCodeHistoryStore } from '../src/main/vscode-config';

// File ACL behavior has its own native tests. Keep these transaction/ownership
// cases independent of Windows ACL subprocess timing.
vi.mock('../src/main/private-file', async importOriginal => ({
  ...await importOriginal<typeof import('../src/main/private-file')>(),
  replacePrivateFile: (path: string, content: string | null) => {
    if (content === null) { if (existsSync(path)) unlinkSync(path); }
    else { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, content); }
  },
}));
const roots: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(original?: string) {
  const appData = mkdtempSync(join(tmpdir(), 'modeldock-vscode-proxy-')); roots.push(appData);
  const targets = vsCodeConfigTargets(appData), states = new Map<string, unknown>();
  const write = (path: string, value: string) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, value); };
  if (original !== undefined) write(targets.settingsPath, original);
  const read = (path: string) => existsSync(path) ? readFileSync(path, 'utf8') : null;
  const store: VsCodeHistoryStore = {
    getManagedState: <T>(key: string, fallback: T): T => structuredClone(states.has(key) ? states.get(key) as T : fallback),
    setManagedState: vi.fn((key: string, value: unknown) => { states.set(key, structuredClone(value)); }),
    createManagedBackup: vi.fn(() => 'encrypted-test-backup'),
  };
  const key = vsCodeHistoryKey(targets.modelsPath);
  const apply = (afterFileCommit?: (index: number) => void) => applyVsCodeFiles(store, appData, read(targets.modelsPath), '[{"models":[]}]', { afterFileCommit });
  const legacy = (settingsCreated = false) => store.setManagedState(key, { version: 1, ...targets, settingsCreated,
    proxy: { before: { present: false }, applied: { present: true, value: 'http://127.0.0.1:19876' } } });
  return { appData, ...targets, states, store, read, write, apply, key, legacy };
}

describe('VS Code settings migration for direct BYOK', () => {
  it.each(['{broken', '{"http.proxy":"http://localhost:7878"}', undefined])('never inspects or alters unrelated settings %s', original => {
    const f = fixture(original); f.apply();
    expect(f.read(f.settingsPath)).toBe(original ?? null);
    expect(f.read(f.modelsPath)).toBe('[{"models":[]}]');
    expect(f.states.has(f.key)).toBe(false);
  });
  it('restores only the still owned setting once and preserves user JSONC', () => {
    const f = fixture('{\n  // keep preference\n  "http.proxy":"http://127.0.0.1:19876", "http.proxySupport":"off", "editor.tabSize":2\n}');
    f.legacy(); f.apply();
    expect(parseJsonc(f.read(f.settingsPath)!)).toEqual({ 'http.proxySupport': 'off', 'editor.tabSize': 2 });
    expect(f.read(f.settingsPath)).toContain('// keep preference');
    expect(f.states.get(f.key)).toBeNull();
    const custom = '{"http.proxy":"http://127.0.0.1:19876"}';
    f.write(f.settingsPath, custom); f.apply();
    expect(f.read(f.settingsPath)).toBe(custom);
  });
  it.each(['{"http.proxy":"http://localhost:7890"}', '{"http.proxy":""}', '{}', undefined])('respects later user edits or deletions %s', original => {
    const f = fixture(original); f.legacy(); f.apply();
    expect(f.read(f.settingsPath)).toBe(original ?? null);
    expect(f.states.get(f.key)).toBeNull();
  });
  it('removes an empty app-created file and keeps a pre-existing one', () => {
    for (const created of [true, false]) {
      const f = fixture('{"http.proxy":"http://127.0.0.1:19876"}');
      f.legacy(created); f.apply();
      if (created) expect(f.read(f.settingsPath)).toBeNull();
      else expect(parseJsonc(f.read(f.settingsPath)!)).toEqual({});
    }
  });
  it('rolls back both files and ownership on failure', () => {
    const original = '{"http.proxy":"http://127.0.0.1:19876"}';
    const f = fixture(original); f.legacy(); f.write(f.modelsPath, '[]');
    const history = f.states.get(f.key);
    expect(() => f.apply(index => { if (index === 1) throw new Error('SYNTHETIC_FAILURE'); })).toThrow('SYNTHETIC_FAILURE');
    expect(f.read(f.settingsPath)).toBe(original);
    expect(f.read(f.modelsPath)).toBe('[]');
    expect(f.states.get(f.key)).toEqual(history);
  });
});

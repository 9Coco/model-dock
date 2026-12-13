import type { BrowserWindow } from 'electron';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { activeToolIds } from '../shared/tool-categories';

/** Isolated smoke build only. Use the real preload and production renderer.
 * The fixture is synthetic. No request or export is made to an external client. */
export async function verifyByok(target: BrowserWindow, output: string): Promise<void> {
  // Wait for a fresh offscreen frame. Hidden Windows can return old pixels from capturePage().
  const execute = (fn: () => unknown) => target.webContents.executeJavaScript('(' + fn.toString() + ')()');
  const report = await execute(async () => {
    const frame = () => new Promise(resolve => setTimeout(resolve, 60));
    for (let n = 0; n < 100 && !document.querySelector('[data-tool-id]'); n++) await frame();
    const api = window.modelDock;
    const before = await api.snapshot();
    const tools = Array.from(document.querySelectorAll<HTMLElement>('[data-tool-id]'), button => button.dataset.toolId);
    if (Object.keys(api).some(name => /gateway|network|proxy|login|relay|account|subscription/i.test(name))) throw new Error('legacy IPC');
    if (before.providers.some(provider => provider.kind !== 'openai-compatible' || Object.hasOwn(provider, 'apiKey'))
      || before.bindings.some(binding => binding.mode !== 'direct')) throw new Error('unexpected legacy records');
    if (!document.querySelector('[data-page="providers"]')) throw new Error('missing providers');
    return { tools, bridge: Boolean(api), title: document.title, bindings: before.bindings };
  });
  if (report.tools.length !== activeToolIds.length || activeToolIds.some(tool => !report.tools.includes(tool))) throw new Error('wrong tool list');
  const capture = async (name: string) => {
    await new Promise(resolve => setTimeout(resolve, 400));
    const frame = await new Promise<Electron.NativeImage>((resolve, reject) => {
      const page = target.webContents;
      const painted = (_event: Electron.Event, _dirty: Electron.Rectangle, image: Electron.NativeImage) => {
        if (image.isEmpty()) return;
        cleanup();
        resolve(image);
      };
      const refresh = setInterval(() => page.invalidate(), 250);
      const timeout = setTimeout(() => { cleanup(); reject(new Error('no fresh offscreen paint: ' + name)); }, 5000);
      const cleanup = () => {
        clearInterval(refresh);
        clearTimeout(timeout);
        page.off('paint', painted);
      };
      page.on('paint', painted);
      page.invalidate();
    });
    writeFileSync(join(output, name), frame.toPNG());
  };
  await capture('electron-smoke.png');
  await execute(async () => {
    document.querySelector<HTMLElement>('[data-action="new-provider"]')!.click();
    await new Promise(resolve => setTimeout(resolve, 100));
    for (const preset of ['gemini', 'opencode', 'opencode-go', 'custom', 'deepseek', 'openai']) {
      if (!document.querySelector('[data-preset-id="' + preset + '"]')) throw new Error('missing API template ' + preset);
    }
    document.querySelector<HTMLElement>('[data-preset-id="gemini"]')!.click();
  });
  await capture('electron-api.png');
  await execute(async () => {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await new Promise(resolve => setTimeout(resolve, 120));
    if (document.querySelector('[data-preset-id]')) throw new Error('provider form still open');
  });
  const after = await execute(async () => {
    const frame = () => new Promise(resolve => setTimeout(resolve, 70));
    for (const category of ['tui', 'desktop']) {
      document.querySelector<HTMLElement>('[data-tool-category="' + category + '"]')!.click();
      await frame();
      for (const button of document.querySelectorAll<HTMLElement>('[role="tabpanel"]:not([hidden]) [data-tool-id]')) {
        button.click();
        await frame();
        if (!document.querySelector('[data-tool-workspace="' + button.dataset.toolId + '"]')) throw new Error('tool not rendered');
        if (!document.querySelector('[data-action="apply-tool-config"]')) throw new Error('sync missing');
      }
    }
    document.querySelector<HTMLElement>('[data-tool-id="vscode"]')!.click();
    await frame();
    return (await window.modelDock.snapshot()).bindings;
  });
  if (JSON.stringify(after) !== JSON.stringify(report.bindings)) throw new Error('navigation changed bindings');
  await capture('electron-tools.png');
  writeFileSync(join(output, 'electron-smoke.json'), JSON.stringify({ ok: true, title: report.title, tools: report.tools, bridge: report.bridge }));
}

import { useEffect, useRef, useState } from 'react';
import { FolderOpen, Monitor, Moon, RefreshCw, Sun } from './MaterialIcon';
import type { ModelDockApi } from '../shared/types';
import type { AppSettings, SettingsSnapshot } from '../shared/settings-types';
import { EmptyState, Toggle, type Notify } from './components';

export function SettingsPanel({ api, snapshot, onSave, notify, dataDir, version }: {
  api?: ModelDockApi;
  snapshot: SettingsSnapshot | null;
  onSave: (patch: Partial<AppSettings>) => Promise<void>;
  notify: Notify;
  dataDir: string;
  version: string;
}) {
  const [busy, setBusy] = useState('');
  const lock = useRef(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const change = async (key: string, patch: Partial<AppSettings>) => {
    if (!api || lock.current) return;
    lock.current = true;
    setBusy(key);
    try { await onSave(patch); }
    catch (error) { notify(error instanceof Error ? error.message : '设置保存失败。', 'error'); }
    finally { lock.current = false; if (mounted.current) setBusy(''); }
  };
  const action = async (key: string, run: () => Promise<void>) => {
    if (!api || lock.current) return;
    lock.current = true;
    setBusy(key);
    try { await run(); }
    catch (error) { notify(error instanceof Error ? error.message : '操作失败。', 'error'); }
    finally { lock.current = false; if (mounted.current) setBusy(''); }
  };
  if (!snapshot) return <EmptyState compact icon={<Monitor size={25} />} title={api?.getSettings ? '正在读取设置' : '等待桌面设置连接'} description="设置由桌面应用保存到本机。升级后请退出旧版，再打开新版程序。" />;
  const settings = snapshot.settings;
  return <section className="settings-panel">
    <section className="settings-section"><h2 className="settings-heading">外观</h2><div className="panel">
      <div className="settings-row"><div className="settings-row-copy"><strong>主题</strong><small>立即应用到全部页面和弹窗。</small></div><div className="settings-control theme-picker" role="group" aria-label="选择主题">{([{ id: 'system', label: '跟随系统', icon: Monitor }, { id: 'light', label: '浅色', icon: Sun }, { id: 'dark', label: '深色', icon: Moon }] as const).map(theme => <button key={theme.id} data-theme-choice={theme.id} className={settings.theme === theme.id ? 'selected' : ''} aria-pressed={settings.theme === theme.id} disabled={!api || !!busy} onClick={() => void change('theme', { theme: theme.id })}><theme.icon size={17} /><strong>{theme.label}</strong></button>)}</div></div>
    </div></section>
    <section className="settings-section"><h2 className="settings-heading">窗口与启动</h2><div className="panel">
      <div className="settings-row"><div className="settings-row-copy"><strong>开机自启</strong><small>{snapshot.launchAtLoginSupported ? settings.launchAtLogin && !snapshot.actualLaunchAtLogin ? snapshot.launchAtLoginReason || '系统登记未生效；关闭后重新开启可重新登记。' : snapshot.actualLaunchAtLogin ? '已登记在系统启动项中。' : '登录系统后自动启动 ModelDock。' : snapshot.launchAtLoginReason || '当前环境不支持设置开机启动。'}</small></div><div className="settings-control"><Toggle checked={settings.launchAtLogin} disabled={!api || !!busy || !snapshot.launchAtLoginSupported} label="开机自启" onChange={launchAtLogin => void change('startup', { launchAtLogin })} /></div></div>
      <div className="settings-row"><div className="settings-row-copy"><strong>静默启动</strong><small>下次启动时留在托盘；点击托盘图标或再次打开程序显示窗口。</small></div><div className="settings-control"><Toggle checked={settings.startHidden} disabled={!api || !!busy} label="静默启动" onChange={startHidden => void change('hidden', { startHidden })} /></div></div>
      <div className="settings-row"><div className="settings-row-copy"><strong>关闭时留在托盘</strong><small>开启后可从托盘重新打开 ModelDock。关闭此项后，关闭窗口会退出应用。</small></div><div className="settings-control"><Toggle checked={settings.closeToTray} disabled={!api || !!busy} label="关闭时留在托盘" onChange={closeToTray => void change('tray', { closeToTray })} /></div></div>
    </div></section>
    <section className="settings-section"><h2 className="settings-heading">本地数据</h2><div className="panel">
      <div className="settings-row"><div className="settings-row-copy"><strong>数据目录</strong><small className="settings-meta"><code>{dataDir || '正在读取目录'}</code></small></div><div className="settings-control"><button className="button small secondary" disabled={!api || !!busy || !dataDir} onClick={() => void action('data-dir', () => api!.openDataDir())}><FolderOpen size={15} />打开目录</button></div></div>
      <div className="settings-row"><div className="settings-row-copy"><strong>ModelDock</strong><small>{version ? `v${version}` : '开发版'} · 设置保存在本机 SQLite 中</small></div><span className="settings-note">自动保存</span></div>
    </div></section>
    {busy && <div className="settings-note" role="status"><RefreshCw size={13} className="spin" />正在应用设置…</div>}
  </section>;
}

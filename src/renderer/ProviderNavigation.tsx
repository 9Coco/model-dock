import { ProviderIcon } from './ProviderIcon';
import type { Provider } from '../shared/types';
import { Plus } from './MaterialIcon';
import './provider-navigation.css';

type ProviderNavigationProps = {
  providers: Provider[];
  selectedProviderId: string | null;
  active: boolean;
  onSelect: (id: string) => void;
  onAddApi: () => void;
};

export function ProviderNavigation({ providers, selectedProviderId, active, onSelect, onAddApi }: ProviderNavigationProps) {
  return <nav className="sidebar-group sidebar-scroll sidebar-providers provider-navigation" data-sidebar-scroll="providers" aria-label="模型供应商导航">
    <div className="provider-navigation-heading" data-sidebar-label="providers">
      <div className="provider-navigation-title">
        <div className="sidebar-group-label"><span>模型供应商</span><span className="nav-count">{providers.length}</span></div>
        <button type="button" data-action="add-api-provider" className="icon-button" title="添加 API 供应商" aria-label="添加 API 供应商" onClick={onAddApi}><Plus size={15} /></button>
      </div>
    </div>
    <div className="provider-category-panel" data-sidebar-provider-category="api">
      {providers.map(provider => <button type="button" key={provider.id}
        data-source-id={provider.id} className={`nav-item source-nav ${active && selectedProviderId === provider.id ? 'active' : ''}`}
        aria-current={active && selectedProviderId === provider.id ? 'page' : undefined} title={provider.name} onClick={() => onSelect(provider.id)}>
        <span className="nav-monogram openai-compatible" aria-hidden="true"><ProviderIcon preset={provider.presetId} name={provider.name} /></span>
        <span>{provider.name}</span>
        <span className={`status-dot ${provider.authStatus === 'ready' && provider.enabled ? 'green' : ''}`} aria-hidden="true" />
      </button>)}
      {!providers.length && <p className="provider-navigation-empty">尚未添加 API</p>}
    </div>
  </nav>;
}

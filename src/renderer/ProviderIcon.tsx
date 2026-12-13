import type { ProviderPresetId } from '../shared/types';
import { KeyRound } from './MaterialIcon';
import { ModelSeriesIcon } from './ModelSeriesIcon';
import { ToolIcon } from './ToolIcon';

const providerSeries: Partial<Record<ProviderPresetId, string>> = {
  openai: 'gpt', anthropic: 'claude', gemini: 'gemini', deepseek: 'deepseek',
  'qwen-token': 'qwen', 'volcengine-agent': 'seed', 'volcengine-token': 'seed',
};

export function ProviderIcon({ preset, name }: { preset?: ProviderPresetId; name?: string }) {
  if (preset === 'opencode' || preset === 'opencode-go') return <ToolIcon tool="opencode" />;
  const series = preset && providerSeries[preset];
  if (series) return <ModelSeriesIcon series={series} />;
  return name ? <span aria-hidden="true">{Array.from(name)[0]?.toUpperCase()}</span> : <KeyRound size={17} />;
}

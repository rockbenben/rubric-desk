import type { AdapterMode, AppSettings, ModelId } from '../../shared/types.js';
import type { DecisionModelAdapter } from './base.js';
import { GeminiDecisionAdapter, resolveModelId } from './geminiDecision.js';
import { LocalDecisionAdapter } from './localDecision.js';
import { LocalMockDecisionAdapter } from './localMockAdapter.js';

export type DecisionAdapterFactory = (settings: AppSettings) => DecisionModelAdapter;

const customAdapters = new Map<string, DecisionAdapterFactory>();

/**
 * Register a custom decision model adapter factory for an adapter mode.
 */
export function registerDecisionAdapter(mode: string, factory: DecisionAdapterFactory): void {
  customAdapters.set(mode, factory);
}

export function resolveDecisionModel(
  settings: Pick<AppSettings, 'adapterMode' | 'model' | 'localDecisionModel'>,
): ModelId {
  if (settings.adapterMode === 'local') {
    return (settings.localDecisionModel || '').trim() || 'local-decision';
  }
  return resolveModelId(settings.model);
}

export function hasRealDecisionEngine(settings: AppSettings): boolean {
  if (settings.adapterMode === 'gemini') {
    return Boolean(settings.geminiApiKey.trim());
  }
  if (settings.adapterMode === 'local') {
    return Boolean((settings.localDecisionUrl || '').trim());
  }
  return customAdapters.has(settings.adapterMode);
}

export function createAdapter(settings: AppSettings): DecisionModelAdapter {
  const custom = customAdapters.get(settings.adapterMode);
  if (custom) return custom(settings);

  if (settings.adapterMode === 'gemini' && settings.geminiApiKey.trim()) {
    return new GeminiDecisionAdapter(settings.geminiApiKey);
  }
  if (settings.adapterMode === 'local') {
    return new LocalDecisionAdapter({
      endpoint: settings.localDecisionUrl || '',
      apiKey: settings.localDecisionApiKey || '',
    });
  }
  return new LocalMockDecisionAdapter();
}

export function adapterIdForMode(mode: AdapterMode): string {
  if (mode === 'mock') return 'local-mock-decision';
  if (mode === 'local') return 'local-decision-http';
  return 'gemini-decisions-v1beta';
}

/**
 * Thin adapter over `shared/providerCatalog.generated.ts` for the rule refiner UI and config importer.
 */

import {
  PROVIDER_CATALOG,
  findCatalogProviderByEndpoint,
  type CatalogProvider,
} from './providerCatalog.generated.js';

export interface ProviderPresetEndpoint {
  label: string;
  url: string;
  baseUrl: string;
  docs?: string;
  apiKeyUrl?: string;
}

export interface ProviderPresetModel {
  id: string;
  name: string;
}

export interface ProviderPreset {
  key: string;
  label: string;
  protocol: 'openai_compat' | 'gemini_generate';
  defaultUrl: string;
  defaultModel: string;
  docs?: string;
  apiKeyUrl?: string;
  endpoints: ProviderPresetEndpoint[];
  models: ProviderPresetModel[];
  apiKeyOptional?: boolean;
  hidden?: boolean;
  notes?: string;
}

function mapCatalogProvider(provider: CatalogProvider): ProviderPreset | null {
  if (provider.protocol !== 'openai' && provider.protocol !== 'gemini') {
    return null;
  }
  const protocol: ProviderPreset['protocol'] =
    provider.protocol === 'gemini' ? 'gemini_generate' : 'openai_compat';
  return {
    key: provider.key,
    label: provider.label,
    protocol,
    defaultUrl: protocol === 'gemini_generate' ? '' : (provider.endpoints[0]?.url || ''),
    defaultModel: provider.defaultModel || provider.models[0]?.id || '',
    docs: provider.docs,
    apiKeyUrl: provider.apiKeyUrl,
    endpoints: provider.endpoints.map((ep) => ({
      label: ep.label,
      url: ep.url,
      baseUrl: ep.baseUrl,
      docs: ep.docs,
      apiKeyUrl: ep.apiKeyUrl,
    })),
    models: provider.models.map((m) => ({
      id: m.id,
      name: m.name,
    })),
    apiKeyOptional: provider.keyOptional,
    hidden: provider.hidden,
  };
}

/**
 * All supported providers (including hidden/subscription-plan endpoints) so
 * existing settings and imported configuration files still resolve.
 */
export const ALL_PROVIDER_PRESETS: ProviderPreset[] = PROVIDER_CATALOG
  .map(mapCatalogProvider)
  .filter((item): item is ProviderPreset => item !== null);

/**
 * Default UI selector list (filters out `hidden: true` endpoints).
 */
export const PROVIDER_PRESETS: ProviderPreset[] = ALL_PROVIDER_PRESETS.filter(
  (p) => !p.hidden,
);

export function findProviderPreset(key: string): ProviderPreset | undefined {
  const normalized = key.trim().toLowerCase();
  if (!normalized) return undefined;
  const direct = ALL_PROVIDER_PRESETS.find((p) => p.key.toLowerCase() === normalized);
  if (direct) return direct;

  // Fallback: match named local runtime endpoints inside Custom LLM (`llm.endpoints`, e.g. Ollama / LM Studio)
  const custom = PROVIDER_CATALOG.find((p) => p.key === 'llm');
  const runtimeEndpoint = custom?.endpoints.find(
    (e) => e.label.toLowerCase().replace(/[^a-z0-9]/g, '') === normalized.replace(/[^a-z0-9]/g, ''),
  );
  if (runtimeEndpoint) {
    return {
      key: normalized,
      label: runtimeEndpoint.label,
      protocol: 'openai_compat',
      defaultUrl: runtimeEndpoint.url,
      defaultModel: '',
      docs: runtimeEndpoint.docs,
      apiKeyUrl: runtimeEndpoint.apiKeyUrl,
      endpoints: [
        {
          label: runtimeEndpoint.label,
          url: runtimeEndpoint.url,
          baseUrl: runtimeEndpoint.baseUrl,
          docs: runtimeEndpoint.docs,
          apiKeyUrl: runtimeEndpoint.apiKeyUrl,
        },
      ],
      models: [],
      apiKeyOptional: true,
    };
  }
  return undefined;
}

function normalizeUrlForMatch(raw?: string): string {
  return (raw || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/chat\/completions$/i, '')
    .toLowerCase();
}

export function inferProviderPresetKey(settings: {
  refinerMode?: string;
  refinerProviderKey?: string;
  refinerUrl?: string;
  refinerProviderLabel?: string;
}): string {
  const explicit = (settings.refinerProviderKey || '').trim();
  if (explicit) {
    const matched = findProviderPreset(explicit);
    if (matched) return matched.key;
    return explicit;
  }
  if (settings.refinerMode === 'gemini_generate') {
    return 'gemini';
  }
  const rawUrl = (settings.refinerUrl || '').trim();
  if (rawUrl) {
    const byCatalog = findCatalogProviderByEndpoint(rawUrl, 'openai');
    if (byCatalog) return byCatalog.key;

    const normalized = normalizeUrlForMatch(rawUrl);
    for (const preset of ALL_PROVIDER_PRESETS) {
      if (preset.protocol !== 'openai_compat') continue;
      if (
        preset.endpoints.some(
          (ep) => normalizeUrlForMatch(ep.url) === normalized || normalizeUrlForMatch(ep.baseUrl) === normalized,
        )
      ) {
        return preset.key;
      }
    }
  }
  const label = (settings.refinerProviderLabel || '').trim().toLowerCase();
  if (label) {
    const byLabel = ALL_PROVIDER_PRESETS.find((p) => p.label.toLowerCase() === label);
    if (byLabel) return byLabel.key;
  }
  return 'llm';
}

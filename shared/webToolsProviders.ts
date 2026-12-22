/**
 * Thin consumer adapter over `shared/providerCatalog.generated.ts`,
 * which is pushed from upstream `web-tools-by-ai` via `yarn sync:providers --consumer=material-desk`.
 */

import { PROVIDER_CATALOG, type CatalogProvider } from './providerCatalog.generated.js';

export interface WebToolsProviderSpec {
  key: string;
  label: string;
  protocol: 'openai_compat' | 'gemini_generate';
  defaultUrl: string;
  defaultModel: string;
  apiKeyOptional?: boolean;
  hidden?: boolean;
  notes?: string;
}

function mapCatalogProvider(provider: CatalogProvider): WebToolsProviderSpec | null {
  if (provider.protocol !== 'openai' && provider.protocol !== 'gemini') {
    return null;
  }
  const protocol: WebToolsProviderSpec['protocol'] =
    provider.protocol === 'gemini' ? 'gemini_generate' : 'openai_compat';
  return {
    key: provider.key,
    label: provider.label,
    protocol,
    defaultUrl: protocol === 'gemini_generate' ? '' : (provider.endpoints[0]?.url || ''),
    defaultModel: provider.defaultModel || provider.models[0]?.id || '',
    apiKeyOptional: provider.keyOptional,
    hidden: provider.hidden,
  };
}

/**
 * All supported providers (including hidden/subscription-plan endpoints) so
 * existing settings and imported `translate-settings.json` files still resolve.
 */
export const ALL_WEB_TOOLS_PROVIDERS: WebToolsProviderSpec[] = PROVIDER_CATALOG
  .map(mapCatalogProvider)
  .filter((item): item is WebToolsProviderSpec => item !== null);

/**
 * Default UI selector list (filters out `hidden: true` endpoints per upstream contract).
 */
export const WEB_TOOLS_PROVIDERS: WebToolsProviderSpec[] = ALL_WEB_TOOLS_PROVIDERS.filter(
  (p) => !p.hidden
);

export function findWebToolsProvider(key: string): WebToolsProviderSpec | undefined {
  const normalized = key.trim().toLowerCase();
  const direct = ALL_WEB_TOOLS_PROVIDERS.find((p) => p.key.toLowerCase() === normalized);
  if (direct) return direct;

  // Fallback: match named local runtime endpoints inside Custom LLM (`llm.endpoints`, e.g. Ollama / LM Studio)
  const custom = PROVIDER_CATALOG.find((p) => p.key === 'llm');
  const runtimeEndpoint = custom?.endpoints.find(
    (e) => e.label.toLowerCase().replace(/[^a-z0-9]/g, '') === normalized.replace(/[^a-z0-9]/g, '')
  );
  if (runtimeEndpoint) {
    return {
      key: normalized,
      label: runtimeEndpoint.label,
      protocol: 'openai_compat',
      defaultUrl: runtimeEndpoint.url,
      defaultModel: '',
      apiKeyOptional: true,
    };
  }
  return undefined;
}

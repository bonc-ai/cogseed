/** Local system/tool diagnostic only, not full history or proof of provider cache reuse. */
import { createHash } from 'node:crypto';

/** V1 (unversioned metrics) omitted schemas and used ambiguous separators. */
export const PROMPT_PREFIX_DIGEST_VERSION = 2;

export interface PromptPrefixParts {
  systemRules: string;
  toolCatalog: readonly { name: string; description?: string; parameters: Record<string, unknown> }[];
  checkpointSummary?: string;
}

export function promptPrefixDigest(parts: PromptPrefixParts): string {
  // JSON frames field boundaries and preserves the transmitted tool/schema
  // order. Do not sort: differently ordered request structures are distinct.
  // Serialize synchronously before streaming; retain only the resulting hash.
  return createHash('sha256')
    .update(JSON.stringify({
      systemRules: parts.systemRules,
      toolCatalog: parts.toolCatalog,
      checkpointSummary: parts.checkpointSummary ?? '',
    }))
    .digest('hex');
}

/** Capability source, never name-based inference; unknown endpoints send nothing. */
export function cacheRequestHints(capability: 'openai-auto-prefix' | 'anthropic-explicit' | 'unknown'): {
  explicitCacheControl: boolean;
  automaticPrefix: boolean;
} {
  if (capability === 'anthropic-explicit') return { explicitCacheControl: true, automaticPrefix: false };
  if (capability === 'openai-auto-prefix') return { explicitCacheControl: false, automaticPrefix: true };
  return { explicitCacheControl: false, automaticPrefix: false };
}

/** Anthropic explicit cache breakpoint on the stable system block only. */
export function anthropicSystemWithCache(
  system: string | undefined,
  cacheMode: 'none' | 'auto_prefix' | 'explicit' | undefined,
): Record<string, unknown> {
  if (!system) return {};
  if (cacheMode !== 'explicit') return { system };
  return { system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }] };
}

/** Host-owned structured read side for KB + Ontology + KSTAR. The model cannot
 * supply owner ids or choose an unscoped source; this tool always narrows to the
 * current user/turn context and records KSTAR agent-read receipts when a real
 * turn id exists. */

import type { AgentTool } from '#core-agent';
import {
  buildCognitionKBContext,
  formatCognitionContextPrompt,
} from '../../features/cognition/context/CognitionKBContextService';
import type { CognitionContextMode } from '../../features/cognition/context/types';
import { recordAssetAgentReads } from '../../features/cognition/agent-read-accounting';
import { maskId } from '../../util/log-redact';
import { createLogger } from '../../logger';

const log = createLogger('kb-context-tool');

export interface KbContextToolOptions {
  userId: string;
  spaceId?: string;
  cid?: string;
  turnId?: string;
  agentId?: string;
  mode?: CognitionContextMode;
}

export function createKbContextTool(opts: KbContextToolOptions): AgentTool {
  const mode: CognitionContextMode = opts.mode || 'core_agent';
  return {
    name: 'kb_context',
    executionMode: 'parallel',
    description:
      'Read a bounded unified context projection from the knowledge base, ontology, and KSTAR assets. '
      + 'Returns structured evidence, exact citations and degradation reasons. Use before answering material, '
      + 'concept, rule, or learned-experience questions; do not invent citations that are not returned.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'The focused user question or task phrase.', maxLength: 2000 },
        max_kb_chunks: { type: 'number', minimum: 1, maximum: 20, description: 'Maximum KB chunks to return. Default 8.' },
        max_ontology_records: { type: 'number', minimum: 1, maximum: 30, description: 'Maximum ontology records to return. Default 8.' },
        max_kstar_assets: { type: 'number', minimum: 1, maximum: 20, description: 'Maximum KSTAR assets to return. Default 6.' },
        mode: {
          type: 'string',
          enum: ['strict_kb', 'kb_agent', 'core_agent'],
          description: 'Projection mode. strict_kb only reads files; the default includes ontology and KSTAR.',
        },
      },
      required: ['query'],
      additionalProperties: false,
    },
    async execute(input) {
      const query = String(input.query ?? '').trim();
      if (!query) return { content: 'kb_context: `query` is required', isError: true };
      const requestedMode = String(input.mode ?? mode) as CognitionContextMode;
      const safeMode: CognitionContextMode = requestedMode === 'strict_kb'
        || requestedMode === 'kb_agent' || requestedMode === 'core_agent'
        ? requestedMode : mode;
      try {
        const packet = await buildCognitionKBContext({
          query,
          userId: opts.userId,
          mode: safeMode,
          ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
          ...(opts.cid ? { cid: opts.cid } : {}),
          ...(opts.agentId ? { agentId: opts.agentId } : {}),
          ...(Number.isFinite(Number(input.max_kb_chunks)) ? { maxKbChunks: Number(input.max_kb_chunks) } : {}),
          ...(Number.isFinite(Number(input.max_ontology_records)) ? { maxOntologyRecords: Number(input.max_ontology_records) } : {}),
          ...(Number.isFinite(Number(input.max_kstar_assets)) ? { maxKstarAssets: Number(input.max_kstar_assets) } : {}),
        });
        if (opts.turnId && packet.kstar.applicableAssets.length) {
          await recordAssetAgentReads({
            userId: opts.userId,
            turnId: opts.turnId,
            ...(opts.cid ? { cid: opts.cid } : {}),
            ...(opts.spaceId ? { spaceId: opts.spaceId } : {}),
          }, packet.kstar.applicableAssets.map(asset => ({
            assetId: asset.assetId,
            assetVersion: asset.version,
          })));
        }
        log.info('kb_context read', {
          user_id: maskId(opts.userId),
          mode: safeMode,
          kb_chunks: packet.kb.chunks.length,
          ontology_records: packet.ontology.records.length,
          kstar_assets: packet.kstar.applicableAssets.length,
        });
        return { content: JSON.stringify({ ...packet, promptBlock: formatCognitionContextPrompt(packet) }, null, 2) };
      } catch (error) {
        log.warn('kb_context failed', { user_id: maskId(opts.userId), error: (error as Error).message });
        return { content: `kb_context failed: ${(error as Error).message}`, isError: true };
      }
    },
  };
}

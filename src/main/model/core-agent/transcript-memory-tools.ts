/** Read existing scoped correction pairs and canonical ONTOLOGY.md names. */
import type { AgentTool } from '#core-agent';
import { loadGlossary } from '../../features/transcript_glossary';
import type { ResolvePersonalFieldsRequest } from '../../features/cognition_kernel/types';
import { OntologyError } from '../../features/cognition/ontology-primitives';
import { cognitionQueryFailure, queryModuleId } from './cognition-query-error';
import { ontologyMdVisibleToTask } from '../../features/cognition/ontology-md/standing';
import { listOntologiesMd, readOntologyMd } from '../../features/cognition/ontology-md/store';
import { safeMdReadRefId } from '../../features/cognition/ontology-md/ref-id';

function normalizeMdDocId(rawModuleId: string): string {
  if (rawModuleId.startsWith('md:')) return rawModuleId.slice(3).trim();
  if (rawModuleId.startsWith('mod-')) return rawModuleId.slice(4).trim();
  return rawModuleId;
}

export function createTranscriptMemoryTools(options: { userId: string; cid?: string; context?: ResolvePersonalFieldsRequest['context'] }): AgentTool[] {
  if (!options.cid) return [];
  const tools: AgentTool[] = [{ name: 'transcript_corrections_query', executionMode: 'parallel',
    description: '修正会议转写前读取已确认的纠错对和本体规范名称。只有本体名称时，先用 cognition_ontology_query(query=名称) 取得正式 moduleId，不猜ID或把名称填入moduleId。省略moduleId仍可读当前会话纠错。仅返回已确认的适用资料，未知/推断实体不作规范名称。结果只提供依据，不代表已改写文件；失败按错误指引处理，不能当作不存在而转去创建。',
    inputSchema: { type: 'object', properties: { moduleId: { type: 'string', maxLength: 160,
      description: '可选。此前 cognition_ontology_query 返回的正式模块 ID，不是显示名称；只有名称时先按 query 查询。' } }, additionalProperties: false },
    async execute(input) {
      try {
        const moduleId = queryModuleId(input.moduleId);
        const visibleDocs = listOntologiesMd(options.userId, { includeArchived: false })
          .map((s) => readOntologyMd(options.userId, s.id))
          .filter((d): d is NonNullable<typeof d> => d !== null && ontologyMdVisibleToTask(d.parsed.meta, options.context));
        const wantedId = moduleId ? normalizeMdDocId(moduleId) : undefined;
        const targetDoc = moduleId
          ? visibleDocs.find((d) => d.id === moduleId || d.id === wantedId)
          : undefined;
        if (moduleId && !targetDoc) {
          throw new OntologyError('not_authorized', 'module outside task scope');
        }
        const matchesVisibleMdEntity = (groupId: string, fieldId: string, correct: string): boolean => {
          const doc = visibleDocs.find(item => item.id === groupId);
          return doc?.parsed.entities.some(entity => entity.name === correct
            && (safeMdReadRefId('entity', doc.id, entity.name, entity.anchorId) === fieldId
              || safeMdReadRefId('entity', doc.id, entity.name) === fieldId)) === true;
        };
        const entries = loadGlossary(options.userId).entries.filter((entry) => {
          if (entry.ontologyRef && !matchesVisibleMdEntity(entry.ontologyRef.groupId, entry.ontologyRef.fieldId, entry.correct)) {
            return false;
          }
          return entry.status === 'active' && (
            entry.scope.global
            || entry.scope.docIds.includes(`chat:${options.cid}`)
            || (targetDoc && (
              entry.scope.scenarioTags.includes(`ontology:${targetDoc.id}`)
              || entry.scope.scenarioTags.includes(`ontology:mod-${targetDoc.id}`)
            ))
          );
        });
        const canonicalNames = targetDoc
          ? targetDoc.parsed.entities.map((ent) => ({
              id: safeMdReadRefId('entity', targetDoc.id, ent.name, ent.anchorId),
              name: ent.name,
              aliases: [],
              version: Math.max(1, targetDoc.parsed.meta.version),
            }))
          : [];
        return { content: JSON.stringify({ entries, canonicalNames, policy: 'Confirmed evidence only; do not infer speaker identities or extend correction scope.' }) };
      } catch (error) { return cognitionQueryFailure('transcript_corrections_query', error, options.userId); }
    },
  }];
  return tools;
}

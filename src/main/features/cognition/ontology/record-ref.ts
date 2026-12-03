/**
 * Resolve the id forms the model and legacy callers actually hold:
 * - formal ontology id: `rule-cognition-ppt-visual-design`
 * - module-scoped citation: `mod-personal/rule-cognition-ppt-visual-design`
 * - retired asset alias: `aa-91ca...` (compatibility.assetAliases or source.refs)
 */
import { loadCognitionStoreSync } from '../../cognition_kernel/store';
import { legacyAssetAliasFor } from '../object-compat';
import { OntologyError } from './model';
import { readOntologyView } from './service';

export function stripOntologyModulePrefix(value: string): string {
  return String(value || '').replace(/^[A-Za-z0-9_-]+\//, '').trim();
}

function recordModuleId(record: { kind: string; moduleId?: string }): string | undefined {
  return record.kind === 'module' ? undefined : record.moduleId;
}

export async function resolveOntologyRecordRefForUser(
  userId: string,
  raw: string,
): Promise<{ recordId: string; moduleId?: string; via: 'exact' | 'scoped' | 'alias' }> {
  const text = String(raw || '').trim();
  if (!text) throw new OntologyError('invalid_input', 'recordId 不能为空');
  const doc = await readOntologyView(userId);

  const exact = doc.records[text];
  if (exact) return { recordId: exact.id, ...(recordModuleId(exact) ? { moduleId: recordModuleId(exact) } : {}), via: 'exact' };

  const scoped = /^([A-Za-z0-9_-]+)\/([A-Za-z0-9_-]+)$/.exec(text);
  if (scoped) {
    const record = doc.records[scoped[2]];
    if (record && (record.kind === 'module' ? record.id === scoped[1] : record.moduleId === scoped[1])) {
      return { recordId: record.id, ...(recordModuleId(record) ? { moduleId: recordModuleId(record) } : {}), via: 'scoped' };
    }
  }

  let aliasId: string | undefined;
  try {
    const store = loadCognitionStoreSync(userId);
    const alias = legacyAssetAliasFor(store, text);
    aliasId = alias?.recordId || alias?.ontologyRefs?.find((ref) => ref.recordId)?.recordId;
  } catch {
    aliasId = undefined;
  }
  if (aliasId) {
    const record = doc.records[aliasId];
    if (record) return { recordId: record.id, ...(recordModuleId(record) ? { moduleId: recordModuleId(record) } : {}), via: 'alias' };
  }

  for (const record of Object.values(doc.records)) {
    if (record.source?.refs?.some((ref) => ref.kind === 'asset' && ref.id === text)) {
      return { recordId: record.id, ...(recordModuleId(record) ? { moduleId: recordModuleId(record) } : {}), via: 'alias' };
    }
  }

  throw new OntologyError('not_found', '该记录当前不存在或不可读取；可用主题查询或资产 id 再试。');
}

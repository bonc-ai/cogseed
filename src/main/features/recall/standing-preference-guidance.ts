/** 长期偏好的知识正文与条件：本体规则优先，旧兼容资产只在未归位时兜底。
 *  兼容资产继续承担 citation 身份、版本与本人授权；正文不再由它定义。 */
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import type { CognitionStoreDocument } from '../cognition_kernel/object-model';
import type { OntologyStatus } from '../cognition/ontology/model';
import {
  ontologyRecordIdFromRefs,
  resolveOntologyRecordGuidance,
} from '../cognition/ontology/record-guidance';
import type { RecallAbilityAssetRecord } from './candidate-service';

export interface StandingPreferenceGuidance {
  recordId?: string;
  status: OntologyStatus | 'missing';
  source: 'ontology' | 'missing';
  body: string;
  applicableWhen?: string[];
  forbiddenWhen?: string[];
}

type GuidanceAsset = Pick<RecallAbilityAssetRecord, 'ontologyRefs'>;

/** citation 只需要稳定的本体记录 ID，不依赖正文是否已归位。 */
export function ontologyRecordIdForAsset(asset: GuidanceAsset): string | undefined {
  return ontologyRecordIdFromRefs(asset.ontologyRefs);
}

function missingGuidance(asset: GuidanceAsset): StandingPreferenceGuidance {
  const recordId = ontologyRecordIdForAsset(asset);
  return {
    ...(recordId ? { recordId } : {}),
    status: 'missing',
    source: 'missing',
    body: '',
  };
}

export function resolveStandingPreferenceGuidance(
  doc: Pick<CognitionStoreDocument, 'ontology'> | undefined,
  asset: GuidanceAsset,
): StandingPreferenceGuidance {
  const guidance = resolveOntologyRecordGuidance(doc?.ontology?.records, asset.ontologyRefs);
  return guidance ? { ...guidance, source: 'ontology' } : missingGuidance(asset);
}

export function readStandingPreferenceGuidance(userId: string, asset: GuidanceAsset): StandingPreferenceGuidance {
  try {
    return resolveStandingPreferenceGuidance(loadCognitionStoreSync(userId), asset);
  } catch {
    return missingGuidance(asset);
  }
}

/** 任意资产共用同一套本体 guidance 解析；长期偏好只是其中一个调用面。 */
export type OntologyAssetGuidance = StandingPreferenceGuidance;
export const readOntologyAssetGuidance = readStandingPreferenceGuidance;
export const resolveOntologyAssetGuidance = resolveStandingPreferenceGuidance;

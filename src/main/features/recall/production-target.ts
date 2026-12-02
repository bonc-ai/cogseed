/** 两家生产目标：cognition/joint 只用于读取历史记录。
 *  新写入对所有账号只允许 ontology/skill；本函数不依赖账号迁移状态。 */
import { recallCandidateError } from './candidate-capabilities';

export type RecallCandidateProductionTarget = 'ontology' | 'skill';
export const TWO_HOMES_TARGET_RETIRED_CODE = 'two_homes_target_retired';

export function isProductionCandidateTarget(value: unknown): value is RecallCandidateProductionTarget {
  return value === 'ontology' || value === 'skill';
}

export function assertProductionCandidateTarget(_userId: string, target: unknown): void {
  if (isProductionCandidateTarget(target)) return;
  throw recallCandidateError(
    TWO_HOMES_TARGET_RETIRED_CODE,
    '旧资产生产契约已下线：知识只能写入本体（ontology）或 SKILL（skill），cognition/joint 与未声明 target 不再接受。',
  );
}

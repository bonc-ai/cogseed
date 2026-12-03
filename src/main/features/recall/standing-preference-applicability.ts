import type { RecallAbilityAssetRecord } from './candidate-service';

export type StandingPreferenceApplicability =
  | 'always' | 'applies' | 'not_applicable' | 'forbidden' | 'unknown';

function normalize(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLocaleLowerCase();
}

function conditionTerms(values: readonly string[] | undefined): string[] {
  const terms = new Set<string>();
  for (const value of values || []) {
    const whole = normalize(value).trim();
    if (whole.length >= 2) terms.add(whole);
    for (const part of whole.split(/[\n;；、，,]+/)) {
      const term = part.trim();
      if (term.length >= 2) terms.add(term);
    }
  }
  return [...terms];
}

function matchesAny(conditions: readonly string[] | undefined, task: string): boolean {
  return conditionTerms(conditions).some((term) => task.includes(term));
}

// 条件常写成完整场景句（“为用户制作 PPT 或其他公开展示用的演示材料时”），
// 字面包含无法命中正常请求。只在适用条件上补一层领域关键词兜底；禁用条件
// 仍只做字面判定，避免“代码”这类词把正常的代码审查误判成禁用场景。
const SCENE_KEYWORDS = [
  'ppt', '演示', '讲解', '解释', '教学', '说明', '介绍',
  '代码', '日志', '报错', '排查', '评审', '审查', '复盘', '总结',
  '周报', '日报', '会议', '方案', '表格',
];

function keywordMatchesAny(conditions: readonly string[] | undefined, task: string): boolean {
  const keywords = new Set<string>();
  for (const condition of conditions || []) {
    const normalized = normalize(condition);
    for (const keyword of SCENE_KEYWORDS) if (normalized.includes(keyword)) keywords.add(keyword);
  }
  return [...keywords].some((keyword) => task.includes(keyword));
}

// 用户明确要求“只要结论/大纲/原文”时，任何长期偏好都不应压过本次格式要求。
// 这些是跨规则的最小化信号，不依赖某条禁用条件的措辞。
const EXPLICIT_MINIMIZATION_TERMS = [
  '只要结论', '只给结论', '只要大纲', '只列大纲', '简短回答',
  '原始字段', '逐字摘录', '不要解释', '无需解释',
];

export function evaluateStandingPreferenceApplicability(
  asset: Pick<RecallAbilityAssetRecord, 'applicableWhen' | 'forbiddenWhen'>,
  taskText: string | undefined,
): StandingPreferenceApplicability {
  const applicable = (asset.applicableWhen || []).filter((value) => String(value || '').trim());
  const forbidden = (asset.forbiddenWhen || []).filter((value) => String(value || '').trim());
  if (!applicable.length && !forbidden.length) return 'always';
  const task = normalize(taskText).trim();
  if (!task) return 'unknown';
  if (EXPLICIT_MINIMIZATION_TERMS.some((term) => task.includes(term))) return 'forbidden';
  if (matchesAny(forbidden, task)) return 'forbidden';
  if (!applicable.length) return 'always';
  if (matchesAny(applicable, task) || keywordMatchesAny(applicable, task)) return 'applies';
  // A general condition plus a recognizable scene signal is not enough to
  // declare the preference inapplicable. Keep the complete conditions and let
  // the model judge them against the actual request.
  if (SCENE_KEYWORDS.some((keyword) => task.includes(keyword))) return 'unknown';
  return 'not_applicable';
}

/** 同一判定也用于 KSTAR 等其它注入面；名字保留长期偏好兼容。 */
export const evaluateGuidanceApplicability = evaluateStandingPreferenceApplicability;

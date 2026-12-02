/**
 * 能力域路由：候选内容先归到两家，再决定结晶出口。
 *
 * 归属按能力域（判断 1）：template/method/skill_method 是程序性知识 → skill；
 * 事实/规则/偏好/认知 → ontology；不确定 → unknown（留池，不猜）。
 */
export type CapabilityDomain = 'ontology' | 'skill' | 'unknown';

export interface CapabilityRoutingInput {
  suggestedType?: string;
  contentCategory?: string;
  judgment?: string;
  value?: string;
  applicableWhen?: readonly string[];
  forbiddenWhen?: readonly string[];
}

export function resolveCapabilityDomain(input: CapabilityRoutingInput): CapabilityDomain {
  const type = String(input.suggestedType ?? '').trim();
  const category = String(input.contentCategory ?? '').trim();
  if (type === 'template' || type === 'skill_method') return 'skill';
  if (category === 'template' || category === 'method') return 'skill';
  if (type === 'cognition' || type === 'personal' || type === 'rule' || type === 'fact') return 'ontology';
  if (category === 'rule' || category === 'preference' || category === 'lesson' || category === 'unclassified') return 'ontology';
  // 无类型/无分类的纯文本：含明确步骤或触发条件的才按程序性处理；其余留池。
  const text = `${input.judgment ?? ''}\n${input.value ?? ''}`;
  if (/(?:步骤|流程|先.{0,12}再|第[一二三四五六七八九十\d]+步|step\s*\d)/i.test(text)) return 'skill';
  if (input.applicableWhen?.length || input.forbiddenWhen?.length) return 'ontology';
  return 'unknown';
}

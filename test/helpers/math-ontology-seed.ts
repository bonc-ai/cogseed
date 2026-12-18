import type { OpaqueOntologyDocument } from '../../src/main/features/cognition_kernel/object-model';

const action = (recordId: string, record: Record<string, unknown>) => ({
  intent: 'create' as const,
  recordId,
  record,
  sourceLabel: '高数种子',
});

const concept = (id: string, name: string, description: string) => action(id, {
  kind: 'entity',
  moduleId: 'math',
  typeId: 'math-concept',
  name,
  description,
  aliases: [],
  identityStatus: 'confirmed',
});

const rule = (
  id: string,
  name: string,
  requirement: string,
  applicableWhen?: string[],
  domainKind?: 'theorem' | 'formula' | 'method' | 'mistake-rule',
) => action(id, {
  kind: 'rule',
  moduleId: 'math',
  name,
  requirement,
  strength: 'required',
  condition: null,
  effect: { kind: 'note' },
  exception: '',
  ...(applicableWhen?.length ? { applicableWhen } : {}),
  ...(domainKind ? { domainKind } : {}),
});

/** Minimal high-math ontology seed used by provider and evaluation tests.
 *  Records are still written through commitOntologyCommand, so scope/version/
 *  archive behavior comes from the production ontology pipeline. */
export const MATH_ONTOLOGY_SEED_ACTIONS = [
  action('math', {
    kind: 'module',
    name: '高等数学',
    description: '函数、导数、极值与闭区间最值。',
    scope: { kind: 'personal' },
  }),
  action('math-concept', {
    kind: 'definition',
    moduleId: 'math',
    name: '数学概念',
    description: '高数概念实体。',
    definitionKind: 'type',
    subjectTypes: [],
    objectTypes: [],
    valueType: 'entity',
    cardinality: 'many',
    cardinalityAnchor: 'subject',
  }),
  concept('concept-function', '函数', '定义域到值域的映射。'),
  concept('concept-derivative', '导数', '函数在一点的瞬时变化率。'),
  concept('concept-stationary', '驻点', '一阶导数为零的点。'),
  concept('concept-monotonicity', '单调性', '函数在区间上递增或递减的性质。'),
  concept('concept-extremum', '极值', '局部范围内的最大或最小值。'),
  concept('concept-closed-extrema', '闭区间最值', '闭区间上的全局最大值或最小值。'),
  concept('concept-endpoint', '端点', '闭区间的边界点。'),
  concept('concept-continuity', '连续性', '函数在区间上无间断。'),
  action('definition-stationary', {
    kind: 'definition',
    moduleId: 'math',
    name: '驻点定义',
    description: '若函数在一点可导且一阶导数为零，则该点为驻点。',
    domainKind: 'concept',
    definitionKind: 'attribute',
    subjectTypes: ['math-concept'],
    objectTypes: [],
    valueType: 'text',
    cardinality: 'one',
    cardinalityAnchor: 'subject',
  }),
  rule(
    'theorem-closed-extrema',
    '闭区间连续函数最值定理',
    '闭区间上的连续函数一定取得最大值和最小值。',
    ['闭区间最值'],
    'theorem',
  ),
  rule(
    'theorem-stationary-necessary',
    '驻点必要条件',
    '可导函数在区间内部取得极值时，该点必为驻点。',
    ['极值'],
    'theorem',
  ),
  rule('formula-power-derivative', '幂函数求导公式', "(x^n)' = n x^(n-1)。", undefined, 'formula'),
  rule('formula-monotonicity', '一阶导数判单调', '区间内一阶导数大于零则函数单调递增。', undefined, 'formula'),
  rule(
    'method-closed-extrema',
    '闭区间最值步骤',
    '先求驻点，再比较驻点和两个端点的函数值，最大者为最大值，最小者为最小值。',
    ['闭区间最值', '端点'],
    'method',
  ),
  rule(
    'mistake-endpoint',
    '常见错误：忘记比较端点',
    '只比较驻点会漏掉端点处的最值。',
    ['闭区间最值'],
    'mistake-rule',
  ),
  rule(
    'mistake-continuity',
    '常见错误：忽略连续性前提',
    '闭区间最值定理要求函数在闭区间上连续。',
    ['闭区间最值', '连续性'],
    'mistake-rule',
  ),
] satisfies Array<{
  intent: 'create';
  recordId: string;
  record: Record<string, unknown>;
  sourceLabel: string;
}>;

export async function seedMathOntology(userId: string): Promise<void> {
  const { createOntologyMd, mutateOntologyMd } = await import('../../src/main/features/cognition/ontology-md/store');
  await createOntologyMd(userId, {
    id: 'math',
    title: '高等数学',
    description: '函数、导数、极值与闭区间最值。',
    scope: 'personal',
    access: 'task',
  });
  await mutateOntologyMd(userId, 'math', {
    kind: 'upsertConcept',
    name: '驻点定义',
    description: '若函数在一点可导且一阶导数为零，则该点为驻点。',
    boundary: '高数概念定义',
  });
  for (const act of MATH_ONTOLOGY_SEED_ACTIONS) {
    if (act.record.kind === 'entity') {
      await mutateOntologyMd(userId, 'math', {
        kind: 'upsertEntity',
        name: String(act.record.name),
        entityType: '数学概念',
        summary: String(act.record.description || ''),
      });
    } else if (act.record.kind === 'rule') {
      const when = Array.isArray(act.record.applicableWhen) ? (act.record.applicableWhen as string[]).join('、') : undefined;
      await mutateOntologyMd(userId, 'math', {
        kind: 'upsertRule',
        title: String(act.record.name),
        ...(when ? { condition: when } : {}),
        body: String(act.record.requirement || ''),
      });
    }
  }
}

export type MathOntologySeedDocument = OpaqueOntologyDocument;

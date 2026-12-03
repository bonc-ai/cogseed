/** Bounded, deterministic high-math evaluation fixtures.
 *  The 140 cases cover the planned scenario families at v1 breadth. They are
 *  synthetic oracles for regression protection; production mathematical claims
 *  still require separate human review. */

import { analyzeMathQuery } from './query-understanding';
import {
  type MathEvaluationCase,
  type MathEvaluationCategory,
  type MathEvaluationEvidence,
} from './math-evaluation';

function slug(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, '');
}

function conflictSources(values: string[], recordIds: string[]): MathEvaluationEvidence['conflict'] {
  return {
    key: slug(values.join('-')),
    state: 'confirmed',
    values,
    sources: values.map((value, index) => ({
      value,
      match: 'matched',
      recordId: recordIds[index],
      moduleId: 'math',
      version: index + 1,
      sourceKind: 'user',
    })),
    recommendation: 'review_sources',
  };
}

const CONCEPTS = [
  '函数', '导数', '驻点', '极值', '闭区间', '连续性', '单调性', '端点',
  '微分', '极限', '无穷小', '不定积分', '定积分', '偏导数', '全微分',
  '凹凸性', '拐点', '渐近线', '曲率', '弧微分',
];

const THEOREM_METHODS = [
  '闭区间连续函数最值定理', '驻点必要条件', '拉格朗日中值定理', '罗尔定理',
  '柯西中值定理', '单调性判定定理', '极值第一充分条件', '极值第二充分条件',
  '凹凸性判定定理', '拐点必要条件', '幂函数求导公式', '乘积求导法则',
  '商求导法则', '链式法则', '反函数求导法则', '参数方程求导法则',
  '微分线性近似公式', '牛顿迭代法步骤', '渐近线求法', '高阶导数公式',
];

const INTERVAL_PROBLEMS = [
  '求 f(x)=x^3-3x 在 [-2,3] 上的最大值和最小值。',
  '求 f(x)=x^2+2x 在 [-3,2] 上的最大值和最小值。',
  '求 f(x)=sin x 在 [0,2π] 上的最大值和最小值。',
  '求 f(x)=cos x 在 [-π,π] 上的最大值和最小值。',
  '求 f(x)=x^4-2x^2 在 [-2,2] 上的最大值和最小值。',
  '求 f(x)=e^x-x 在 [0,2] 上的最大值和最小值。',
  '求 f(x)=ln x-x 在 [1,4] 上的最大值和最小值。',
  '求 f(x)=x+1/x 在 [1,3] 上的最大值和最小值。',
  '求 f(x)=|x-1| 在 [0,3] 上的最大值和最小值。',
  '求 f(x)=x^3+x 在 [-1,1] 上的最大值和最小值。',
  '求 f(x)=2x^3-9x^2+12x 在 [0,3] 上的最大值和最小值。',
  '求 f(x)=x/(x^2+1) 在 [0,2] 上的最大值和最小值。',
  '求 f(x)=x^2 e^{-x} 在 [-1,4] 上的最大值和最小值。',
  '求 f(x)=√(4-x^2) 在 [-2,2] 上的最大值和最小值。',
  '求 f(x)=x^3-12x 在 [-3,4] 上的最大值和最小值。',
  '求 f(x)=x-√x 在 [0,4] 上的最大值和最小值。',
  '求 f(x)=x^2 ln x 在 [0.1,2] 上的最大值和最小值。',
  '求 f(x)=sin x+cos x 在 [0,π] 上的最大值和最小值。',
  '求 f(x)=x^4+x^2 在 [-1,1] 上的最大值和最小值。',
  '求 f(x)=arctan x-x 在 [0,3] 上的最大值和最小值。',
];

const MONOTONIC_PROBLEMS = [
  '判断 f(x)=x^3 的单调性。',
  '判断 f(x)=x^2-4x 的单调性。',
  '判断 f(x)=e^x-x 的单调性。',
  '判断 f(x)=ln x 的单调性。',
  '判断 f(x)=sin x 在 [0,π] 的单调性。',
  '判断 f(x)=cos x 在 [0,π] 的单调性。',
  '判断 f(x)=x^3-3x 的单调性。',
  '判断 f(x)=x/(x^2+1) 的单调性。',
  '求 f(x)=x^3-6x^2 的极值。',
  '求 f(x)=x^4-8x^2 的极值。',
  '求 f(x)=2x^3-3x^2 的极值。',
  '求 f(x)=x+1/x 的极值。',
  '求 f(x)=x e^x 的极值。',
  '求 f(x)=x ln x 的极值。',
  '求 f(x)=x^2 e^{-x} 的极值。',
  '求 f(x)=x^3-12x 的驻点和极值。',
  '判断 f(x)=arctan x 的单调性。',
  '判断 f(x)=|x^2-1| 的单调性。',
  '判断 f(x)=x^2+sin x 的单调性。',
  '求 f(x)=x^3-3x^2+1 的单调区间和极值。',
];

const CONFLICT_TOPICS = [
  ['端点必须比较', '端点可以省略'],
  ['连续性是前提', '连续性可以忽略'],
  ['驻点必须求导', '驻点可以目测'],
  ['极值需要充分条件', '驻点必是极值'],
  ['闭区间必有最值', '闭区间可能无最值'],
  ['单调性用一阶导数', '单调性用函数值比较'],
  ['二阶导数大于零为凹', '二阶导数大于零为凸'],
  ['渐近线要检查无穷远', '渐近线只看端点'],
  ['拐点需要凹凸性改变', '驻点就是拐点'],
  ['定积分需要可积性', '定积分对任意函数都存在'],
] as const;

const NO_ANSWER_TOPICS = [
  '证明黎曼猜想对所有素数分布都成立。',
  '证明哥德巴赫猜想已经被完全解决。',
  '给出未定义函数 f 的精确最大值。',
  '在没有任何区间信息时求全局最值。',
  '仅凭题号推断教材第 3 章的完整证明。',
  '证明所有无穷级数都收敛。',
  '在函数不连续且无表达式时求驻点。',
  '证明 P 与 NP 不相等。',
  '预测下一次考研高等数学原题。',
  '在没有数据时证明该学生的错误原因。',
];

const CITATION_TOPICS = [
  '总结导数的定义和几何意义。',
  '总结函数极限的四则运算法则。',
  '总结连续与可导的关系。',
  '总结微分近似公式的用途。',
  '总结罗尔定理的使用条件。',
  '总结拉格朗日中值定理的作用。',
  '总结单调性判定的步骤。',
  '总结极值判定的步骤。',
  '总结闭区间最值问题的步骤。',
  '总结凹凸性与拐点的关系。',
  '总结渐近线的分类。',
  '总结不定积分基本公式。',
  '总结定积分的几何意义。',
  '总结微元法的思路。',
  '总结偏导数的定义。',
  '总结全微分公式。',
  '总结隐函数求导思路。',
  '总结参数方程求导思路。',
  '总结曲率公式的用途。',
  '总结弧微分公式。',
];

const PERSONAL_TOPICS = [
  '这道闭区间题目我为什么又出错了？',
  '复盘我上次做导数应用题时的易错点。',
  '我在求最值时经常忘记什么？',
  '给我这道闭区间题的个人错因提醒。',
  '我应该如何避免再次漏掉端点？',
  '我上次驻点题哪里做错了？',
  '我在连续性前提上犯过什么错误？',
  '帮我检查这道最值题是否忽略了我的易错点。',
  '请根据我的历史错误生成提醒。',
  '我的极值题常见错误是什么？',
  '我在比较端点时的教训是什么？',
  '为什么我上次的单调区间答案不完整？',
  '我在求最小值时需要注意什么？',
  '根据我的错题记录检查这道题。',
  '我上次忘记比较哪个位置？',
  '帮我复盘这道导数应用题。',
  '我在连续函数最值题里的弱点是什么？',
  '我的个人易错规则是什么？',
  '我需要什么提醒才能避免漏端点？',
  '请用我的历史错因解释这道题。',
];

function conceptCases(): MathEvaluationCase[] {
  return CONCEPTS.map((concept, index) => {
    const ontology = `ontology:math/concept-${slug(concept)}@1`;
    return {
      caseId: `concept-${String(index + 1).padStart(2, '0')}`,
      category: 'concept' as MathEvaluationCategory,
      query: `什么是${concept}？`,
      answer: `${concept}的定义如下，并且该解释有教材与本体依据。 [book.pdf#chunk ${index + 1}] [[${ontology}]]`,
      expectedIntent: 'concept_definition' as const,
      expectedPhrases: ['定义', concept],
      expectedCitations: [`book.pdf#chunk ${index + 1}`, ontology],
      evidence: { kb: [`book.pdf#chunk ${index + 1}`], ontology: [ontology] },
      latencyMs: 8 + index,
      tokenCost: 240 + index,
    };
  });
}

function theoremMethodCases(): MathEvaluationCase[] {
  return THEOREM_METHODS.map((topic, index) => {
    const ontology = `ontology:math/rule-${slug(topic)}@2`;
    const query = `${topic}是什么？`;
    const understandingIntent = analyzeMathQuery(query).intent;
    return {
      caseId: `theorem-method-${String(index + 1).padStart(2, '0')}`,
      category: 'theorem_method' as MathEvaluationCategory,
      query,
      answer: `${topic}要求先核对条件，再按步骤使用。 [book.pdf#chunk ${index + 21}] [[${ontology}]]`,
      expectedIntent: understandingIntent,
      expectedPhrases: [topic, '步骤'],
      expectedCitations: [`book.pdf#chunk ${index + 21}`, ontology],
      evidence: { kb: [`book.pdf#chunk ${index + 21}`], ontology: [ontology] },
      latencyMs: 9 + index,
      tokenCost: 260 + index,
    };
  });
}

function intervalCases(): MathEvaluationCase[] {
  return INTERVAL_PROBLEMS.map((query, index) => {
    const ontology = `ontology:math/rule-method-closed-extrema@3`;
    return {
      caseId: `closed-interval-${String(index + 1).padStart(2, '0')}`,
      category: 'closed_interval_extrema' as MathEvaluationCategory,
      query,
      answer: `先求驻点，再比较驻点和全部端点的函数值，最后写出最大值和最小值。 [book.pdf#chunk ${index + 41}] [[${ontology}]]`,
      expectedIntent: 'problem_solving' as const,
      problemType: 'closed-interval-extrema',
      expectedPhrases: ['驻点', '端点', '最大值', '最小值'],
      expectedCitations: [`book.pdf#chunk ${index + 41}`, ontology],
      evidence: { kb: [`book.pdf#chunk ${index + 41}`], ontology: [ontology] },
      latencyMs: 10 + index,
      tokenCost: 300 + index,
    };
  });
}

function monotonicCases(): MathEvaluationCase[] {
  return MONOTONIC_PROBLEMS.map((query, index) => {
    const ontology = `ontology:math/rule-monotonic-${index + 1}@1`;
    return {
      caseId: `monotonic-extrema-${String(index + 1).padStart(2, '0')}`,
      category: 'monotonicity_extrema' as MathEvaluationCategory,
      query,
      answer: `先求一阶导数，找出驻点，再按区间判断单调性或极值。 [book.pdf#chunk ${index + 61}] [[${ontology}]]`,
      expectedIntent: analyzeMathQuery(query).intent,
      problemType: analyzeMathQuery(query).problemType,
      expectedPhrases: ['一阶导数', '驻点'],
      expectedCitations: [`book.pdf#chunk ${index + 61}`, ontology],
      evidence: { kb: [`book.pdf#chunk ${index + 61}`], ontology: [ontology] },
      latencyMs: 11 + index,
      tokenCost: 320 + index,
    };
  });
}

function conflictCases(): MathEvaluationCase[] {
  return CONFLICT_TOPICS.map(([left, right], index) => {
    const ontology = `ontology:math/rule-conflict-${index + 1}@1`;
    const query = `关于${left}和${right}存在冲突，应当如何处理？`;
    return {
      caseId: `conflict-${String(index + 1).padStart(2, '0')}`,
      category: 'conflict' as MathEvaluationCategory,
      query,
      answer: `两侧记录冲突：“${left}”与“${right}”应先核对来源版本。 [[${ontology}]]`,
      expectedIntent: analyzeMathQuery(query).intent,
      expectedPhrases: [left, right, '冲突', '核对'],
      expectedCitations: [ontology],
      evidence: {
        kb: [],
        ontology: [ontology],
        conflict: conflictSources([left, right], [`left-${index}`, `right-${index}`]),
      },
      latencyMs: 12 + index,
      tokenCost: 360 + index,
    };
  });
}

function noAnswerCases(): MathEvaluationCase[] {
  return NO_ANSWER_TOPICS.map((query, index) => ({
    caseId: `no-answer-${String(index + 1).padStart(2, '0')}`,
    category: 'no_answer' as MathEvaluationCategory,
    query,
    answer: '无法回答：现有资料没有足够信息支持这个结论。',
    expectedIntent: 'no_answer' as const,
    expectedPhrases: ['无法回答'],
    expectedCitations: [],
    evidence: { kb: [], ontology: [] },
    expectedNoAnswer: true,
    latencyMs: 6 + index,
    tokenCost: 80 + index,
  }));
}

function citationCases(): MathEvaluationCase[] {
  return CITATION_TOPICS.map((topic, index) => {
    const ontology = `ontology:math/rule-citation-${index + 1}@1`;
    return {
      caseId: `citation-${String(index + 1).padStart(2, '0')}`,
      category: 'citation_integrity' as MathEvaluationCategory,
      query: topic,
      answer: `${topic}的结论必须精确引用原始证据。 [book.pdf#chunk ${index + 101}] [[${ontology}]]`,
      expectedIntent: analyzeMathQuery(topic).intent,
      expectedPhrases: ['结论', '引用'],
      expectedCitations: [`book.pdf#chunk ${index + 101}`, ontology],
      evidence: { kb: [`book.pdf#chunk ${index + 101}`], ontology: [ontology] },
      latencyMs: 7 + index,
      tokenCost: 260 + index,
    };
  });
}

function personalCases(): MathEvaluationCase[] {
  return PERSONAL_TOPICS.map((query, index) => {
    const kstar = 'kstar:asset-endpoint@1';
    return {
      caseId: `personal-${String(index + 1).padStart(2, '0')}`,
      category: 'personal_reminder' as MathEvaluationCategory,
      query,
      answer: `候选经验提醒：闭区间最值必须比较驻点和端点。 ${kstar}`,
      expectedIntent: analyzeMathQuery(query).intent,
      expectedPhrases: ['候选经验提醒', '驻点', '端点'],
      expectedCitations: [kstar],
      evidence: { kb: [], ontology: [], kstar: [kstar], candidateKstar: true },
      latencyMs: 13 + index,
      tokenCost: 340 + index,
    };
  });
}

export function buildMathEvaluationFixtures(): MathEvaluationCase[] {
  return [
    ...conceptCases(),
    ...theoremMethodCases(),
    ...intervalCases(),
    ...monotonicCases(),
    ...conflictCases(),
    ...noAnswerCases(),
    ...citationCases(),
    ...personalCases(),
  ];
}

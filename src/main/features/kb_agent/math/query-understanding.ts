/** Deterministic high-math query understanding. This is intentionally rule-based
 *  and explainable; it does not call an LLM and never fabricates domain facts. */

export type MathQueryIntent =
  | 'concept_definition'
  | 'theorem_lookup'
  | 'problem_solving'
  | 'summary'
  | 'similar_problem'
  | 'mistake_review'
  | 'mindmap'
  | 'conflict_check'
  | 'no_answer'
  | 'general';

export interface MathQueryUnderstanding {
  intent: MathQueryIntent;
  domain: 'calculus' | 'general';
  problemType?: string;
  concepts: string[];
  methods: string[];
  formulas: string[];
  constraints: string[];
  confidence: number;
}

const CONCEPTS: Array<[RegExp, string]> = [
  [/驻点|stationary point|critical point|临界点/i, '驻点'],
  [/导数|derivative|求导/i, '导数'],
  [/极值|extremum|extrema/i, '极值'],
  [/最值|最大值|最小值|maximum|minimum/i, '最值'],
  [/单调|monotonic/i, '单调性'],
  [/连续|continuous|continuity/i, '连续性'],
  [/端点|endpoint/i, '端点'],
  [/闭区间|closed interval/i, '闭区间'],
];

const METHODS: Array<[RegExp, string]> = [
  [/闭区间.*(最值|max|min)|最值.*闭区间/i, 'closed-interval-extrema-method'],
  [/驻点|critical point/i, 'critical-point-method'],
  [/单调|monotonic/i, 'monotonicity-method'],
  [/端点|endpoint/i, 'endpoint-comparison-method'],
];

function has(text: string, pattern: RegExp): boolean {
  return pattern.test(text);
}

export function analyzeMathQuery(query: string): MathQueryUnderstanding {
  const text = String(query ?? '').trim();
  const concepts = CONCEPTS.filter(([pattern]) => has(text, pattern)).map(([, label]) => label);
  const methods = METHODS.filter(([pattern]) => has(text, pattern)).map(([, label]) => label);
  const formulas = [...new Set(text.match(/\bf\s*'?\s*\([^)]*\)\s*=[^，。；\s]+/gi) ?? [])]
    .map(value => value.trim());
  const constraints = [...new Set(text.match(/\[[^\[\]]+\]|\([^)]*\)/gi) ?? [])]
    .filter(value => /[-\d,]|∞|infty/i.test(value))
    .map(value => value.trim());

  let intent: MathQueryIntent = 'general';
  if (/什么是|定义是|define|definition/i.test(text)) intent = 'concept_definition';
  else if (/定理|theorem|公式|formula|法则|方法|步骤/i.test(text)) intent = 'theorem_lookup';
  else if (/相似|类似|similar|推荐.*(题|练习)|练习题/i.test(text)) intent = 'similar_problem';
  else if (/仅凭|没有数据|在没有任何|在函数不连续且无表达式|未定义.*函数|预测.*原题|任意函数|所有.*都|已经被完全解决|证明.*猜想|证明.*不相等/.test(text)) intent = 'no_answer';
  else if (/错题|易错|为什么.*错|出错|做错|错误|错因|教训|弱点|提醒|复盘/i.test(text)) intent = 'mistake_review';
  else if (/脑图|知识图谱|mind ?map/i.test(text)) intent = 'mindmap';
  else if (/冲突|矛盾|conflict/i.test(text)) intent = 'conflict_check';
  else if (/总结|summary|概括/i.test(text)) intent = 'summary';
  else if (/求|计算|solve|最大值|最小值|derivative/i.test(text)) intent = 'problem_solving';

  let problemType: string | undefined;
  const hasMax = /最大值|maximum/i.test(text);
  const hasMin = /最小值|minimum/i.test(text);
  const hasInterval = /闭区间|closed interval|\[.*\]/.test(text);
  if ((hasMax && hasMin && hasInterval) || /closed.interval.extrema/i.test(text)) {
    problemType = 'closed-interval-extrema';
  } else if ((/驻点|critical point/i.test(text) && /极值|extrem/i.test(text))
    || /极值|extremum|extrema/i.test(text)) {
    problemType = 'critical-point-extrema';
  } else if (/单调|monotonic/i.test(text)) {
    problemType = 'monotonicity';
  }

  // Concept, theorem/formula and conflict questions may name a domain topic,
  // but do not assert that the user is asking to solve that problem type.
  if (intent !== 'problem_solving' && intent !== 'similar_problem') {
    problemType = undefined;
  }
  if (problemType === 'closed-interval-extrema') {
    for (const concept of ['连续性', '导数', '驻点', '极值', '端点', '闭区间']) {
      if (!concepts.includes(concept)) concepts.push(concept);
    }
    if (!methods.includes('closed-interval-extrema-method')) methods.unshift('closed-interval-extrema-method');
  }

  const matchedSignals = Number(intent !== 'general') + concepts.length + methods.length
    + formulas.length + Number(Boolean(problemType));
  const confidence = text ? Math.min(0.95, 0.25 + matchedSignals * 0.15) : 0;
  return {
    intent,
    domain: concepts.length || problemType ? 'calculus' : 'general',
    ...(problemType ? { problemType } : {}),
    concepts: [...new Set(concepts)],
    methods: [...new Set(methods)],
    formulas,
    constraints,
    confidence,
  };
}

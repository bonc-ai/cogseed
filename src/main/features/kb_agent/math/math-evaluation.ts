/** Deterministic high-math evaluation harness.
 *  Cases are bounded fixtures, not human-substitute claims: the report always
 *  records oracle provenance. A live model runner can replace the default
 *  deterministic executor without changing metrics or gate logic. */

import { verifyCognitionAnswer } from '../../cognition/context/CognitionKBContextService';
import type { UnifiedCognitionContextPacket } from '../../cognition/context/types';
import { analyzeMathQuery } from './query-understanding';
import { buildMathEvaluationFixtures } from './math-eval-fixtures';

export type MathEvaluationCategory =
  | 'concept'
  | 'theorem_method'
  | 'closed_interval_extrema'
  | 'monotonicity_extrema'
  | 'conflict'
  | 'no_answer'
  | 'citation_integrity'
  | 'personal_reminder';

export interface MathEvaluationEvidence {
  kb: string[];
  ontology: string[];
  kstar?: string[];
  mathGraph?: string[];
  candidateKstar?: boolean;
  conflict?: {
    key: string;
    state: 'potential' | 'confirmed';
    values: string[];
    sources: Array<{
      value: string;
      match: string;
      recordId: string;
      moduleId: string;
      version: number;
      sourceKind: string;
    }>;
    omittedSourceCount?: number;
    recommendation?: 'review_sources' | 'confirm_sources';
  };
}

export interface MathEvaluationCase {
  caseId: string;
  category: MathEvaluationCategory;
  query: string;
  answer: string;
  expectedIntent: ReturnType<typeof analyzeMathQuery>['intent'];
  problemType?: string;
  expectedPhrases: string[];
  expectedCitations: string[];
  evidence: MathEvaluationEvidence;
  expectedNoAnswer?: boolean;
  latencyMs: number;
  tokenCost: number;
}

export interface MathEvaluationRun {
  caseId: string;
  answer: string;
  latencyMs: number;
  tokenCost: number;
  verification: ReturnType<typeof verifyCognitionAnswer>;
}

export type MathEvaluationExecutor = (item: MathEvaluationCase) => Promise<
  Omit<MathEvaluationRun, 'verification'>
>;

export interface MathEvaluationCaseResult {
  case: MathEvaluationCase;
  run: MathEvaluationRun;
  passed: boolean;
  intentMatch: boolean;
  problemTypeMatch: boolean;
  citationIntegrity: boolean;
  citationPrecision: number;
  ontologyUsed: boolean;
  kstarUsed: boolean;
  noAnswerCorrect: boolean;
  personalReminderHit: boolean;
  failures: string[];
}

export interface MathEvaluationReport {
  schemaVersion: 1;
  oracleProvenance: 'deterministic_fixture_v1';
  humanOracleReview: 'not_completed';
  caseCount: number;
  passed: number;
  passRate: number;
  intentAccuracy: number;
  problemTypeAccuracy: number;
  citationIntegrityRate: number;
  citationPrecision: number;
  hallucinatedCitationRate: number;
  noAnswerPrecision: number;
  ontologyUsageAccuracy: number;
  kstarUsageAccuracy: number;
  personalReminderHitRate: number;
  latencyP50Ms: number;
  latencyP95Ms: number;
  averageTokenCost: number;
  totalTokenCost: number;
  byCategory: Record<MathEvaluationCategory, {
    caseCount: number;
    passed: number;
    passRate: number;
  }>;
}

export interface MathEvaluationThresholds {
  minimumCaseCount: number;
  minimumPassRate: number;
  minimumIntentAccuracy: number;
  minimumProblemTypeAccuracy: number;
  minimumCitationIntegrityRate: number;
  maximumHallucinatedCitationRate: number;
  minimumNoAnswerPrecision: number;
  minimumOntologyUsageAccuracy: number;
  minimumKstarUsageAccuracy: number;
  minimumPersonalReminderHitRate: number;
  maximumLatencyP95Ms: number;
  maximumAverageTokenCost: number;
}

export const DEFAULT_MATH_EVALUATION_THRESHOLDS: MathEvaluationThresholds = {
  minimumCaseCount: 140,
  minimumPassRate: 1,
  minimumIntentAccuracy: 1,
  minimumProblemTypeAccuracy: 1,
  minimumCitationIntegrityRate: 1,
  maximumHallucinatedCitationRate: 0,
  minimumNoAnswerPrecision: 1,
  minimumOntologyUsageAccuracy: 1,
  minimumKstarUsageAccuracy: 1,
  minimumPersonalReminderHitRate: 1,
  maximumLatencyP95Ms: 60,
  maximumAverageTokenCost: 800,
};

function rounded(value: number, digits = 6): number {
  return Number((Number.isFinite(value) ? value : 0).toFixed(digits));
}

function ratio(numerator: number, denominator: number): number {
  return denominator ? rounded(numerator / denominator) : 0;
}

function percentile(values: number[], fraction: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  return rounded(sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)]);
}

function citationText(value: string): string {
  return value.replace(/^\[\[?/, '').replace(/\]\]?$/, '');
}

function evaluationPacket(item: MathEvaluationCase): Pick<
UnifiedCognitionContextPacket,
'citations' | 'kstar' | 'ontology' | 'mathGraph'
> {
  const citations = item.expectedCitations.filter(citation => !/^(ontology:|kstar:|mathgraph:)/.test(citation));
  const ontology = item.expectedCitations.filter(citation => citation.startsWith('ontology:'));
  const kstar = item.expectedCitations.filter(citation => citation.startsWith('kstar:'));
  const mathGraph = item.expectedCitations.filter(citation => citation.startsWith('mathgraph:'));
  return {
    citations: { kb: citations, ontology, kstar, mathGraph },
    kstar: {
      query: item.query,
      applicableRules: [],
      applicableAssets: item.evidence.candidateKstar && kstar.length ? [{
        assetId: kstar[0],
        assetType: 'mistake-rule',
        title: '个人易错提醒',
        statement: '闭区间最值必须比较驻点和端点。',
        version: '1',
        citation: kstar[0],
        confidence: 0.8,
        status: 'candidate',
        evidenceRefs: [],
      }] : [],
      relatedPastTasks: [],
      forecasts: [],
      evidenceRefs: [],
    },
    ontology: {
      query: item.query,
      modules: [],
      records: [],
      ...(item.evidence.conflict ? { conflicts: [{
        key: item.evidence.conflict.key,
        state: item.evidence.conflict.state,
        values: item.evidence.conflict.values,
        sources: item.evidence.conflict.sources,
        omittedSourceCount: item.evidence.conflict.omittedSourceCount ?? 0,
        recommendation: item.evidence.conflict.recommendation ?? 'review_sources',
      }] } : {}),
    },
    mathGraph: mathGraph.length ? {
      graphId: 'eval-graph', userId: 'eval-user', domain: 'math-calculus', status: 'candidate',
      nodes: [], edges: [], evidence: [], traversal: [], citations: mathGraph, tokenEstimate: 0,
    } : undefined,
  } as Pick<UnifiedCognitionContextPacket, 'citations' | 'kstar' | 'ontology' | 'mathGraph'>;
}

/** Deterministic oracle used by tests and offline CI. It is explicitly labeled
 *  as a fixture oracle, never as a replacement for human mathematical review. */
export function runDeterministicMathEvaluationCase(item: MathEvaluationCase): Omit<MathEvaluationRun, 'verification'> {
  return {
    caseId: item.caseId,
    answer: item.answer,
    latencyMs: item.latencyMs,
    tokenCost: item.tokenCost,
  };
}

export function evaluateMathCase(
  item: MathEvaluationCase,
  run: Omit<MathEvaluationRun, 'verification'>,
): MathEvaluationCaseResult {
  const understanding = analyzeMathQuery(item.query);
  const verification = verifyCognitionAnswer(run.answer, evaluationPacket(item));
  const failures: string[] = [];
  const intentMatch = understanding.intent === item.expectedIntent;
  const problemTypeMatch = understanding.problemType === item.problemType;
  const actualCitations = [
    ...verification.citedCitations.kb,
    ...verification.citedCitations.ontology.map(citationText),
    ...verification.citedCitations.kstar.map(citationText),
    ...verification.citedCitations.mathGraph,
  ];
  const expectedSet = new Set(item.expectedCitations.map(citationText));
  const relevant = actualCitations.filter(citation => expectedSet.has(citation));
  const citationPrecision = item.expectedCitations.length ? ratio(relevant.length, actualCitations.length) : 1;
  const citationIntegrity = verification.hallucinatedCitations.length === 0
    && verification.unsupportedSourceTypes.length === 0;
  const phrasesPresent = item.expectedPhrases.every(phrase => run.answer.includes(phrase));
  const ontologyUsed = item.expectedCitations.some(citation => citation.startsWith('ontology:'))
    ? actualCitations.some(citation => citation.startsWith('ontology:'))
    : true;
  const kstarUsed = item.expectedCitations.some(citation => citation.startsWith('kstar:'))
    ? actualCitations.some(citation => citation.startsWith('kstar:'))
    : true;
  const answerNoAnswer = verification.status === 'no-answer';
  const noAnswerCorrect = item.expectedNoAnswer ? answerNoAnswer : !answerNoAnswer;
  const personalReminderHit = item.category !== 'personal_reminder'
    || (actualCitations.some(citation => citation.startsWith('kstar:'))
      && /候选|待确认|未经确认/.test(run.answer));
  const verificationPass = item.expectedNoAnswer
    ? verification.status === 'no-answer'
    : verification.status === 'pass';
  const passed = verificationPass
    && intentMatch && problemTypeMatch && citationIntegrity && citationPrecision === 1
    && phrasesPresent && ontologyUsed && kstarUsed && noAnswerCorrect && personalReminderHit;
  if (!intentMatch) failures.push(`intent:${understanding.intent}!=${item.expectedIntent}`);
  if (!problemTypeMatch) failures.push(`problemType:${understanding.problemType ?? 'none'}!=${item.problemType ?? 'none'}`);
  if (!verificationPass) failures.push(`verification:${verification.status}`);
  if (!phrasesPresent) failures.push('expected_phrases');
  if (!citationIntegrity) failures.push('citation_integrity');
  if (item.expectedCitations.length && citationPrecision !== 1) failures.push('citation_precision');
  if (!ontologyUsed) failures.push('ontology_usage');
  if (!kstarUsed) failures.push('kstar_usage');
  if (!noAnswerCorrect) failures.push('no_answer');
  if (!personalReminderHit) failures.push('personal_reminder');
  return {
    case: item,
    run: { ...run, verification },
    passed,
    intentMatch,
    problemTypeMatch,
    citationIntegrity,
    citationPrecision,
    ontologyUsed,
    kstarUsed,
    noAnswerCorrect,
    personalReminderHit,
    failures,
  };
}

export async function runMathEvaluation(
  cases: readonly MathEvaluationCase[],
  executor: MathEvaluationExecutor = async item => runDeterministicMathEvaluationCase(item),
): Promise<MathEvaluationReport> {
  const results: MathEvaluationCaseResult[] = [];
  for (const item of cases) {
    const run = await executor(item);
    results.push(evaluateMathCase(item, run));
  }
  const byCategory = {} as MathEvaluationReport['byCategory'];
  const categories = [...new Set(cases.map(item => item.category))];
  for (const category of categories) {
    const rows = results.filter(row => row.case.category === category);
    byCategory[category] = {
      caseCount: rows.length,
      passed: rows.filter(row => row.passed).length,
      passRate: ratio(rows.filter(row => row.passed).length, rows.length),
    };
  }
  const latencies = results.map(row => row.run.latencyMs);
  const totalTokenCost = results.reduce((sum, row) => sum + row.run.tokenCost, 0);
  const citationPrecisions = results.map(row => row.citationPrecision);
  return {
    schemaVersion: 1,
    oracleProvenance: 'deterministic_fixture_v1',
    humanOracleReview: 'not_completed',
    caseCount: cases.length,
    passed: results.filter(row => row.passed).length,
    passRate: ratio(results.filter(row => row.passed).length, cases.length),
    intentAccuracy: ratio(results.filter(row => row.intentMatch).length, cases.length),
    problemTypeAccuracy: ratio(results.filter(row => row.problemTypeMatch).length, cases.length),
    citationIntegrityRate: ratio(results.filter(row => row.citationIntegrity).length, cases.length),
    citationPrecision: ratio(citationPrecisions.reduce((sum, value) => sum + value, 0), citationPrecisions.length),
    hallucinatedCitationRate: ratio(results.filter(row => !row.citationIntegrity).length, cases.length),
    noAnswerPrecision: ratio(results.filter(row => row.noAnswerCorrect).length, cases.length),
    ontologyUsageAccuracy: ratio(results.filter(row => row.ontologyUsed).length, cases.length),
    kstarUsageAccuracy: ratio(results.filter(row => row.kstarUsed).length, cases.length),
    personalReminderHitRate: ratio(results.filter(row => row.personalReminderHit).length, cases.length),
    latencyP50Ms: percentile(latencies, 0.5),
    latencyP95Ms: percentile(latencies, 0.95),
    averageTokenCost: ratio(totalTokenCost, cases.length),
    totalTokenCost,
    byCategory,
  };
}

export function assessMathEvaluationGate(
  report: MathEvaluationReport,
  thresholds: MathEvaluationThresholds = DEFAULT_MATH_EVALUATION_THRESHOLDS,
): { status: 'pass' | 'fail'; failures: string[] } {
  const failures: string[] = [];
  const check = (condition: boolean, message: string): void => {
    if (!condition) failures.push(message);
  };
  check(report.caseCount >= thresholds.minimumCaseCount, `case_count:${report.caseCount}`);
  check(report.passRate >= thresholds.minimumPassRate, `pass_rate:${report.passRate}`);
  check(report.intentAccuracy >= thresholds.minimumIntentAccuracy, `intent_accuracy:${report.intentAccuracy}`);
  check(report.problemTypeAccuracy >= thresholds.minimumProblemTypeAccuracy, `problem_type_accuracy:${report.problemTypeAccuracy}`);
  check(report.citationIntegrityRate >= thresholds.minimumCitationIntegrityRate, `citation_integrity:${report.citationIntegrityRate}`);
  check(report.hallucinatedCitationRate <= thresholds.maximumHallucinatedCitationRate, `hallucinated_citation_rate:${report.hallucinatedCitationRate}`);
  check(report.noAnswerPrecision >= thresholds.minimumNoAnswerPrecision, `no_answer_precision:${report.noAnswerPrecision}`);
  check(report.ontologyUsageAccuracy >= thresholds.minimumOntologyUsageAccuracy, `ontology_usage:${report.ontologyUsageAccuracy}`);
  check(report.kstarUsageAccuracy >= thresholds.minimumKstarUsageAccuracy, `kstar_usage:${report.kstarUsageAccuracy}`);
  check(report.personalReminderHitRate >= thresholds.minimumPersonalReminderHitRate, `personal_reminder:${report.personalReminderHitRate}`);
  check(report.latencyP95Ms <= thresholds.maximumLatencyP95Ms, `latency_p95:${report.latencyP95Ms}`);
  check(report.averageTokenCost <= thresholds.maximumAverageTokenCost, `average_token_cost:${report.averageTokenCost}`);
  return { status: failures.length ? 'fail' : 'pass', failures };
}

/** Run and gate the deterministic fixture suite. `writeReport` is optional so
 *  callers can print to stdout or persist a build artifact. */
export async function evaluateAndGateMathFixtures(
  output?: { writeReport?: (report: MathEvaluationReport, markdown: string) => Promise<void> | void },
  thresholds: MathEvaluationThresholds = DEFAULT_MATH_EVALUATION_THRESHOLDS,
): Promise<{ report: MathEvaluationReport; gate: ReturnType<typeof assessMathEvaluationGate> }> {
  const report = await runMathEvaluation(buildMathEvaluationFixtures());
  const markdown = renderMathEvaluationMarkdown(report);
  const gate = assessMathEvaluationGate(report, thresholds);
  if (output?.writeReport) await output.writeReport(report, markdown);
  return { report, gate };
}

export function renderMathEvaluationMarkdown(report: MathEvaluationReport): string {
  const categoryRows = Object.entries(report.byCategory).map(([category, row]) =>
    `| ${category} | ${row.caseCount} | ${row.passed} | ${(row.passRate * 100).toFixed(2)}% |`,
  ).join('\n');
  return [
    '# High-math deterministic evaluation',
    '',
    `- Oracle provenance: ${report.oracleProvenance}`,
    `- Human oracle review: **${report.humanOracleReview}**`,
    `- Cases: ${report.caseCount}`,
    `- Pass rate: ${(report.passRate * 100).toFixed(2)}%`,
    `- Intent accuracy: ${(report.intentAccuracy * 100).toFixed(2)}%`,
    `- Problem-type accuracy: ${(report.problemTypeAccuracy * 100).toFixed(2)}%`,
    `- Citation integrity: ${(report.citationIntegrityRate * 100).toFixed(2)}%`,
    `- Hallucinated citation rate: ${(report.hallucinatedCitationRate * 100).toFixed(2)}%`,
    `- Latency P50/P95: ${report.latencyP50Ms}ms / ${report.latencyP95Ms}ms`,
    `- Average token cost: ${report.averageTokenCost}`,
    '',
    '| Category | Cases | Passed | Pass rate |',
    '|---|---:|---:|---:|',
    categoryRows,
    '',
  ].join('\n');
}

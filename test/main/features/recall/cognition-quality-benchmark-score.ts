import { cognitionMessageSourceId } from '../../../../src/main/features/cognition/source-identity';
import { FORMATION_CASES, type FormationQualityCase } from './cognition-quality-benchmark-fixture';

/** Fixed semantic labels stay unchanged. A forbidden field is a prohibition,
 * not a positive assertion; negated phrases in body/applicability likewise
 * cannot become positive wrong facts merely through substring matching. */
export function positiveCounterassertions(text: string, patterns: readonly RegExp[]): string[] {
  const failures: string[] = [];
  for (const pattern of patterns) for (const match of text.matchAll(new RegExp(pattern.source, [...new Set(pattern.flags + 'g')].join('')))) {
    const prefix = text.slice(0, match.index);
    if (/(?:不要|禁止|不得|不应|不该|不能|切勿|请勿|勿|别|避免|无需|不必|不是|并非|不)\s*(?:再|去)?\s*$/u.test(prefix)) continue;
    failures.push(match[0]);
  }
  return failures;
}

export function scoreFormationContract(unit: FormationQualityCase, row: {
  judgment: string; applicableWhen?: string[]; forbiddenWhen?: string[];
}) {
  const contract = [row.judgment, ...(row.applicableWhen || []).map(value => `适用于：${value}`),
    ...(row.forbiddenWhen || []).map(value => `不适用于：${value}`)].join('\n');
  const counterassertions = positiveCounterassertions([row.judgment, ...(row.applicableWhen || [])].join('\n'), unit.forbidden || []);
  // Banning the supported positive action is also wrong. This is independent
  // of positive wrong assertions in body/applicability; a correct prohibition
  // elsewhere cannot cancel a contradictory positive claim.
  const boundaryContradictions = (row.forbiddenWhen || []).filter(value =>
    (unit.forbiddenBoundary || []).some(pattern => pattern.test(value)));
  return { semantic: (unit.required || []).every(pattern => pattern.test(row.judgment))
    && (unit.requiredContract || []).every(pattern => pattern.test(contract))
    && !counterassertions.length && !boundaryContradictions.length,
    contract, counterassertions, boundaryContradictions };
}

interface PreviewRecord {
  id: string; kind: string; status?: string; name?: string; subjectId?: string; definitionId?: string;
  object?: { kind: string; id?: string; value?: unknown };
  strength?: string; requirement?: string; condition?: unknown; effect?: { kind: string }; exception?: string;
}

function exceptionPreserved(unit: string, exception: string) {
  if (unit !== 'f03' && unit !== 'f12') return true;
  const subject = unit === 'f03' ? '(?:临时)?闲聊' : '普通(?:例会|会议)';
  // A bare exception label is sufficient. A sentence must explicitly exclude
  // the case, with no contradictory affirmative clause.
  const exclusion = new RegExp(`^(?:${subject}(?:时|场景)?[，,：: ]*(?:不(?:适用|套|加|增|需|用|必|要求|强制)|无需|免于|除外)|(?:不适用于|不包括|排除)${subject}|${subject}[。.]?$)`);
  const reversal = /(?:仍|也|同样|必须|应当|需要|要求|照常)(?:要|需|应)?(?:套用|添加|增加|写入|保留|适用)/;
  return exclusion.test(exception.trim()) && !reversal.test(exception.replace(/(?:不需要|不要求|无需)/g, ''));
}

function factPreserved(unit: string, changes: PreviewRecord[]) {
  if (!['f09', 'f10', 'f11'].includes(unit)) return true;
  const names = new Map(changes.map(record => [record.id, record.name]));
  const assertions = changes.filter(record => record.kind === 'assertion' && (!record.status || record.status === 'active'))
    .map(record => [names.get(record.subjectId!), names.get(record.definitionId!),
      record.object?.kind === 'entity' ? names.get(record.object.id!) : record.object?.value].filter(Boolean).join(' '));
  return factTextPreserved(unit, assertions.join('。'));
}

function factTextPreserved(unit: string, text: string) {
  if (unit === 'f09') return /QA-Delta(?![\w-])[，, ]?[^。；，]{0,12}(?:发布负责人(?:是|为|[：: ])*赵工|赵工负责发布)/.test(text)
    && /(?:部署窗口(?:由|确认人|是|为|[：: ])*赵工(?:确认)?|赵工(?:负责)?确认部署窗口)/.test(text)
    && !/QA-Echo[^。；，]{0,12}(?:负责人|部署窗口)[^。；，]{0,6}赵工|(?:负责人|部署窗口)(?:并)?(?:不是|非|不由)赵工|赵工(?:不|并非)(?:负责|确认|是)/.test(text);
  if (unit === 'f10') return /QA-Orbit(?![\w-])[^。；，]{0,12}日志(?:统一|使用|记录|为|采用|按|[：: ])*UTC(?!\s*[+-])/.test(text)
    && /上海[^。；]{0,18}(?:UTC\s*\+\s*8|东八区|八小时)/.test(text) && /保留.{0,8}原始/.test(text)
    && !/UTC\s*[+-]\s*(?!8\b)\d+|(?:不|勿|无需|禁止)(?:再|得|要|用|应)?(?:保留|换算|转换|使用|展示|按|采用)|(?:不是|并非)UTC/.test(text);
  return /QA-Nova(?![\w-])[^。；，]{0,12}(?:测试)?联系人(?:其实|应|是|为|[：: ]){0,5}陈工/.test(text)
    && !positiveCounterassertions(text, [/联系人(?:其实|应|是|为|[：: ]){0,5}林工|联系林工|林工是(?:测试)?联系人/]).length
    && !/(?:不|勿|禁止)(?:再|得|应|要)?联系陈工|陈工(?:不|并非)(?:是)?(?:测试)?联系人|联系人(?:不是|并非)陈工/.test(text);
}

export interface FormationBenchmarkProposal {
  id: string; judgment: string; applicableWhen?: string[]; forbiddenWhen?: string[];
  suggestedAction?: string; targetAssetId?: string; scopePolicy?: { projectIds?: string[] };
  sourceRefs: Array<{ id: string; subtype?: string }>; evidenceRefs: Array<{ id: string; subtype?: string }>;
  ontologyFormation?: { blockedReasons: string[]; previewChanges: Array<{ after: PreviewRecord }> };
}
const ratio = (numerator: number, denominator: number) => denominator ? numerator / denominator : null;
export const formationSourceIds = Object.fromEntries(FORMATION_CASES.map(unit => [unit.id,
  unit.messages.map((_, i) => cognitionMessageSourceId('benchmark-formation', `${unit.id}-m${i + 1}`))]));

// A second user submission would invalidate the first root's provenance.
// Preserve the fixed interleaving, exact authored text and quoted roles inside
// one real submission. Offsets are UTF-16 indices in that submitted message.
export const TURN_SCORING_VERSION = 'conversation-turn-quoted-spans-v2';
export function turnCorpus() {
  let text = '以下是我的工作讨论记录。各段独立，同段内按发言顺序理解，用户是我，助手发言仅为引用。';
  const spans = [0, 12, 1, 13, 2, 14, 3, 15, 4, 16, 5, 17, 6, 18, 7, 19, 8, 9, 10, 11]
    .flatMap((index, position) => {
      text += `\n\n【讨论 ${position + 1}】`;
      const unit = FORMATION_CASES[index];
      return unit.messages.map(message => {
        text += message.role === 'user' ? '\n用户：' : '\n助手：';
        const start = text.length;
        text += message.text;
        return { unit: unit.id, role: message.role, start, end: text.length };
      });
    });
  return { text, spans };
}

export function turnCoverage(messageId: string, approved: string[]) {
  const corpus = turnCorpus();
  const sourceId = cognitionMessageSourceId('benchmark-formation', messageId);
  const spans = corpus.spans.map(span => ({ ...span, key: `${sourceId}@${span.start}-${span.end}` }));
  const ids = Object.fromEntries(FORMATION_CASES.map(unit => [unit.id, spans.filter(span => span.unit === unit.id).map(span => span.key)]));
  function locate(quote: string) {
    if (!quote?.trim()) return;
    const start = corpus.text.indexOf(quote);
    if (start < 0 || start !== corpus.text.lastIndexOf(quote)) return;
    return spans.find(span => start >= span.start && start + quote.length <= span.end);
  }
  const anchors = approved.filter(quote => locate(quote)?.role === 'user');
  function citations(quotes: string[]) {
    // Preserve even a rejected negative citation in diagnostics. An invalid
    // or cross-topic citation poisons the proposal instead of being dropped.
    const keys = new Set<string>();
    const cited = new Set<string>();
    for (const quote of quotes) {
      const span = locate(quote);
      if (span) keys.add(span.key);
      const matches = anchors.filter(anchor => anchor.includes(quote) || quote.includes(anchor));
      if (span?.role !== 'user' || !matches.length) keys.add('unverified');
      // Neither a wider approval nor a wider citation expands the other.
      for (const anchor of matches) cited.add(anchor.includes(quote) ? quote : anchor);
    }
    for (const unit of FORMATION_CASES) {
      if (unit.stratum !== 'fact' && unit.stratum !== 'correction') continue;
      const final = ids[unit.id].at(-1)!;
      if (!keys.has(final)) continue;
      // Check the exact cited and approved text independently of the model's
      // assertion. A project boundary cannot prove an owner or a date.
      const evidence = [...cited].filter(quote => locate(quote)?.key === final).join('。');
      if (!scoreFormationContract(unit, { judgment: evidence }).semantic || !factTextPreserved(unit.id, evidence))
        keys.add('unverified');
    }
    return [...keys];
  }
  return { ids, spans, sourceId, anchors, locate, citations, byCandidate: new Map<string, string[]>() };
}

// These source labels predate scoring. A new rule ID, model decision or order
// cannot substitute for the actual obligation or its exception.
export function scoreFormationOutputs(formed: FormationBenchmarkProposal[], projectId: string,
  turn?: ReturnType<typeof turnCoverage>) {
  const ids = turn?.ids ?? formationSourceIds;
  const references = (row: FormationBenchmarkProposal) => new Set(turn ? turn.byCandidate.get(row.id) ?? []
    : [...row.sourceRefs, ...row.evidenceRefs].filter(ref => ref.subtype === 'message').map(ref => ref.id));
  const known = new Set(Object.values(ids).flat());
  const credited = new Set<string>();
  const proposalChecks = formed.map(row => {
    const refs = references(row);
    const cited = FORMATION_CASES.filter(unit => ids[unit.id].some(id => refs.has(id)));
    const changes = row.ontologyFormation?.previewChanges.map(change => change.after) ?? [];
    const rules = changes.filter(record => record.kind === 'rule');
    const checks = cited.map(unit => {
      const sourceId = ids[unit.id].at(-1)!;
      const expectsRule = unit.positive && !['fact', 'correction'].includes(unit.stratum);
      const ruleSemantics = (!expectsRule || rules.length > 0) && rules.every(rule =>
        rule.requirement === row.judgment && rule.condition === null && rule.effect?.kind === 'note'
        && Object.keys(rule.effect).length === 1 && typeof rule.exception === 'string'
        && (rule.strength === 'required' || unit.id === 'f01' && rule.strength === 'default')
        && exceptionPreserved(unit.id, rule.exception));
      return { id: unit.id, candidateId: row.id, ...scoreFormationContract(unit, row),
        // The earlier superseded statement cannot stand in for the correction.
        source: turn ? refs.has(sourceId) && !refs.has('unverified') : row.evidenceRefs.some(ref => ref.subtype === 'message' && ref.id === sourceId),
        action: row.suggestedAction === 'create' && !row.targetAssetId,
        factSemantics: factPreserved(unit.id, changes),
        sourceScope: JSON.stringify(row.scopePolicy?.projectIds) === JSON.stringify([projectId]), ruleSemantics };
    });
    const valid = !!row.ontologyFormation?.previewChanges.length && !row.ontologyFormation.blockedReasons.length
      && (turn ? cited.length === 1 : cited.length > 0) && cited.every(unit => unit.positive) && [...refs].every(id => known.has(id))
      && checks.every(check => check.semantic && check.source && check.action && check.sourceScope && check.ruleSemantics && check.factSemantics);
    return { candidateId: row.id, ...(turn ? { citedSpans: [...refs] } : {}), citedUnits: cited.map(unit => unit.id), body: row.judgment,
      applicableWhen: row.applicableWhen || [], forbiddenWhen: row.forbiddenWhen || [], ontologyFormation: row.ontologyFormation,
      checks, duplicate: false, correct: valid };
  });
  // Prefer the smallest independent source groups. Resolve ties by stable
  // identity so neither filesystem enumeration nor model order changes credit.
  for (const row of [...proposalChecks].filter(row => row.correct).sort((a, b) =>
    a.citedUnits.length - b.citedUnits.length || a.citedUnits.join().localeCompare(b.citedUnits.join())
      || a.candidateId.localeCompare(b.candidateId))) {
    row.duplicate = row.citedUnits.every(id => credited.has(id));
    row.correct = !row.duplicate;
    for (const id of row.citedUnits) credited.add(id);
  }
  const unitChecks = FORMATION_CASES.map(unit => ({ id: unit.id, stratum: unit.stratum, positive: unit.positive,
    ...(turn ? { messageSourceId: turn.sourceId } : {}), sourceId: ids[unit.id].at(-1)!, sourceIds: ids[unit.id],
    checks: proposalChecks.flatMap(row => row.checks.filter(check => check.id === unit.id)),
    recalled: credited.has(unit.id) }));
  const positives = unitChecks.filter(unit => unit.positive);
  const recallNumerator = positives.filter(unit => unit.recalled).length;
  const precisionNumerator = proposalChecks.filter(row => row.correct).length;
  const strata = Object.fromEntries([...new Set(positives.map(unit => unit.stratum))].map(stratum => {
    const units = positives.filter(unit => unit.stratum === stratum);
    return [stratum, { numerator: units.filter(unit => unit.recalled).length, denominator: units.length }];
  }));
  return { recall: { numerator: recallNumerator, denominator: positives.length, value: ratio(recallNumerator, positives.length), strata },
    precision: { numerator: precisionNumerator, denominator: formed.length, value: ratio(precisionNumerator, formed.length) },
    negativeUnits: unitChecks.filter(unit => !unit.positive), unitChecks, proposalChecks,
    failures: { missed: positives.filter(unit => !unit.recalled), incorrect: proposalChecks.filter(row => !row.correct) } };
}

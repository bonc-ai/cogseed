/**
 * Task-open rule digest: the KSTAR projection only carries Recall assets, so a
 * migrated ontology rule can be invisible to the task even when it applies.
 * Scan active task-visible rules directly, apply the same source admission as
 * ontology queries, and record a read receipt. Failure is non-blocking.
 */
import { localCalendarDay } from './calendar-day';
import { OntologyError, isCalendarDate, type OntologyRule } from './model';
import { ontologyModuleVisibleToTask, queryOntologyRules } from './query';
import { recordOntologyQueryReadReceipt } from './query-receipt';
import { ontologySearchTokens } from './search-text';
import { rankOntologyRuleCandidates } from './semantic-candidates';
import { readOntologyView } from './service';
import { assessOntologySources, type OntologySourceContext } from './source-admission';

export interface TaskRuleDigestRule {
  name: string;
  requirement: string;
  strength: string;
  citation: string;
  module: { id: string; name: string };
  retrieval?: 'lexical' | 'semantic';
  semanticScore?: number;
}

export interface TaskRuleDigest {
  rules: TaskRuleDigestRule[];
  complete: boolean;
  errorCode?: string;
}

export async function readTaskRuleDigest(userId: string, input: {
  goal: string;
  at?: string;
  context?: OntologySourceContext;
  receiptRunId?: string;
  limit?: number;
}): Promise<TaskRuleDigest> {
  const goal = String(input.goal || '').trim();
  if (!goal) return { rules: [], complete: true };
  const at = input.at || localCalendarDay();
  if (!isCalendarDate(at)) return { rules: [], complete: false, errorCode: 'invalid_time' };
  try {
    const doc = await readOntologyView(userId);
    const statuses = await assessOntologySources(userId, doc, input.context || {});
    const tokens = ontologySearchTokens(goal).filter((token) => token.length >= 2);
    const asciiTokens = tokens.filter((token) => /^[a-z0-9]+$/.test(token) && token.length >= 3);
    const cjkTokens = tokens.filter((token) => !/^[a-z0-9]+$/.test(token));
    let candidates = Object.values(doc.records).flatMap((record): OntologyRule[] => {
      if (record.kind !== 'rule' || record.status !== 'active' || record.access !== 'task') return [];
      const rule = record;
      const module = doc.records[rule.moduleId];
      if (!module || module.kind !== 'module' || module.status !== 'active' || !ontologyModuleVisibleToTask(module, input.context)) return [];
      if (statuses.get(rule.id) && statuses.get(rule.id) !== 'allowed') return [];
      const values = [rule.name, rule.requirement, ...(rule.applicableWhen || [])]
        .map((value) => String(value).normalize('NFKC').toLowerCase());
      const joined = values.join('\u0000');
      const nameText = String(rule.name).normalize('NFKC').toLowerCase();
      const matched = tokens.filter((token) => joined.includes(token));
      const asciiMatched = asciiTokens.some((token) => joined.includes(token));
      const nameMatched = tokens.some((token) => nameText.includes(token));
      const cjkMatched = cjkTokens.filter((token) => joined.includes(token)).length;
      return asciiMatched || nameMatched || cjkMatched >= 2 ? [rule] : [];
    }).slice(0, 20);
    let semanticIds = new Set<string>();
    let semanticScores = new Map<string, number>();
    if (!candidates.length) {
      const semanticRules = Object.values(doc.records).filter((record): record is OntologyRule => {
        if (record.kind !== 'rule' || record.status !== 'active' || record.access !== 'task') return false;
        const module = doc.records[record.moduleId];
        if (!module || module.kind !== 'module' || module.status !== 'active' || !ontologyModuleVisibleToTask(module, input.context)) return false;
        const status = statuses.get(record.id);
        return !status || status === 'allowed';
      });
      const ranked = await rankOntologyRuleCandidates(userId, goal, semanticRules, { limit: Math.max(1, Math.min(input.limit ?? 5, 10)) });
      candidates = ranked.candidates.map((candidate) => candidate.rule);
      semanticIds = new Set(candidates.map((rule) => rule.id));
      semanticScores = new Map(ranked.candidates.map((candidate) => [candidate.rule.id, candidate.score]));
    }
    if (!candidates.length) return { rules: [], complete: true };

    const byModule = new Map<string, typeof candidates>();
    for (const rule of candidates) byModule.set(rule.moduleId, [...(byModule.get(rule.moduleId) || []), rule]);
    const rows: Array<{ name: string; requirement: string; strength: string; citation: string; module: { id: string; name: string } }> = [];
    const refs: Array<{ moduleId: string; recordId: string; recordVersion: number; kind: 'rule'; sourceKind: 'user' | 'candidate' | 'legacy' }> = [];
    for (const [moduleId, rules] of byModule) {
      const queried = queryOntologyRules(doc, {
        moduleId,
        task: { at, purpose: 'review', taskKind: goal },
      });
      for (const rule of rules) {
        const row = queried.find((item) => item.rule.id === rule.id);
        if (!row || row.match === 'not_matched') continue;
        const module = doc.records[moduleId];
        rows.push({
          name: row.rule.name,
          requirement: row.rule.requirement,
          strength: row.rule.strength,
          citation: `[[ontology:${moduleId}/${rule.id}@${rule.version}]]`,
          module: { id: moduleId, name: module && module.kind === 'module' ? module.name : moduleId },
          ...(semanticIds.has(rule.id) ? { retrieval: 'semantic' as const, semanticScore: semanticScores.get(rule.id) } : {}),
        });
        refs.push({ moduleId, recordId: rule.id, recordVersion: rule.version, kind: 'rule', sourceKind: rule.source.kind });
        if (rows.length >= Math.max(1, Math.min(input.limit ?? 5, 10))) break;
      }
      if (rows.length >= Math.max(1, Math.min(input.limit ?? 5, 10))) break;
    }
    if (refs.length) {
      await recordOntologyQueryReadReceipt(userId, input.receiptRunId, refs).catch(() => undefined);
    }
    return { rules: rows, complete: true };
  } catch (error) {
    return {
      rules: [],
      complete: false,
      errorCode: error instanceof OntologyError ? error.code : error instanceof Error ? error.message.slice(0, 200) : 'rule_digest_failed',
    };
  }
}

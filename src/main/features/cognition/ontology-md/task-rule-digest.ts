/**
 * Task-open rule digest: scan active task-visible `ONTOLOGY.md` rules directly
 * with source scope filtering and record an L2 read receipt. Failure is non-blocking.
 */
import { OntologyError, isCalendarDate, type OntologyTaskScopeContext } from '../ontology-primitives';
import type { AssetRuntimeContext } from '../runtime-eligibility';
import { localCalendarDay } from '../ontology-shared/calendar-day';
import { recordOntologyQueryReadReceipt } from '../ontology-shared/query-receipt';
import { ontologySearchTokens } from '../ontology-shared/search-text';
import { evaluateBotRuleCondition, ontologyMdVisibleToTask } from './standing';
import { listOntologiesMd, readOntologyMd } from './store';
import { safeMdReadRefId } from './ref-id';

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
  context?: OntologyTaskScopeContext & AssetRuntimeContext;
  receiptRunId?: string;
  limit?: number;
}): Promise<TaskRuleDigest> {
  const goal = String(input.goal || '').trim();
  if (!goal) return { rules: [], complete: true };
  const at = input.at || localCalendarDay();
  if (!isCalendarDate(at)) return { rules: [], complete: false, errorCode: 'invalid_time' };
  try {
    const tokens = ontologySearchTokens(goal).filter((token) => token.length >= 2);
    const asciiTokens = tokens.filter((token) => /^[a-z0-9]+$/.test(token) && token.length >= 3);
    const cjkTokens = tokens.filter((token) => !/^[a-z0-9]+$/.test(token));
    const maxRules = Math.max(1, Math.min(input.limit ?? 5, 10));

    const summaries = listOntologiesMd(userId, { includeArchived: false });
    const scored: Array<{
      score: number;
      row: TaskRuleDigestRule;
      ref: { moduleId: string; recordId: string; recordVersion: number; kind: 'rule'; sourceKind: 'user' };
    }> = [];
    for (const summary of summaries) {
      const doc = readOntologyMd(userId, summary.id);
      if (!doc || !ontologyMdVisibleToTask(doc.parsed.meta, input.context)) continue;
      const docVersion = Math.max(1, Math.trunc(doc.parsed.meta.version || 1));
      for (const rule of doc.parsed.rules) {
        const scope = evaluateBotRuleCondition(rule.condition, input.context?.agentId);
        if (!scope.visible) continue;
        const values = [rule.title, scope.effectiveCondition, rule.body, rule.exception || '']
          .map((value) => String(value).normalize('NFKC').toLowerCase());
        const joined = values.join('\u0000');
        const nameText = String(rule.title).normalize('NFKC').toLowerCase();
        const asciiMatched = asciiTokens.some((token) => joined.includes(token));
        const nameMatched = tokens.some((token) => nameText.includes(token));
        const cjkMatched = cjkTokens.filter((token) => joined.includes(token)).length;
        if (!asciiMatched && !nameMatched && cjkMatched < 2 && !(cjkTokens.length === 1 && joined.includes(cjkTokens[0]))) continue;
        const recordId = safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId);
        const score = (nameMatched ? 5 : 0) + (asciiMatched ? 3 : 0) + cjkMatched + (rule.unconditional ? 1 : 0);
        scored.push({
          score,
          row: {
            name: rule.title,
            requirement: rule.body,
            strength: rule.unconditional ? 'required' : 'default',
            citation: `[[ontology:${doc.id}/${recordId}@${docVersion}]]`,
            module: { id: doc.id, name: doc.parsed.meta.title },
          },
          ref: {
            moduleId: doc.id,
            recordId,
            recordVersion: docVersion,
            kind: 'rule',
            sourceKind: 'user',
          },
        });
      }
    }
    scored.sort((a, b) => b.score - a.score || a.row.citation.localeCompare(b.row.citation));
    const picked = scored.slice(0, maxRules);
    if (picked.length) {
      await recordOntologyQueryReadReceipt(userId, input.receiptRunId, picked.map((p) => p.ref)).catch(() => undefined);
    }
    return { rules: picked.map((p) => p.row), complete: true };
  } catch (error) {
    return {
      rules: [],
      complete: false,
      errorCode: error instanceof OntologyError ? error.code : error instanceof Error ? error.message.slice(0, 200) : 'rule_digest_failed',
    };
  }
}

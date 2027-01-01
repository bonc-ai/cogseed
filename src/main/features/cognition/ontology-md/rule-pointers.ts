/**
 * L1.5 conditional rule pointers directly from Markdown-first `ONTOLOGY.md` files.
 * Scans conditional rules (`!rule.unconditional`) from active task-visible ontologies
 * (unconditional rules are already loaded directly in L1) and promotes high-signal pointers
 * resolvable via `cognition_ontology_query(recordId)`.
 */
import { createLogger } from '../../../logger';
import { logErrorRef, maskId } from '../../../util/log-redact';
import { isLightweightTurnText } from '../../kstar/task-route';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../p3-feature-flags';
import { normalizeOntologySearchText, ontologySearchScore } from '../ontology-shared/search-text';
import { rankOntologyMdItemsHybrid, type HybridRankCandidate } from './hybrid-ranker';
import type { OntologyMdDocument } from './model';
import { evaluateBotRuleCondition, ontologyMdVisibleToTask } from './standing';
import type { OntologyMdTaskScope } from './task-scope';
import { listOntologiesMd, readOntologyMd } from './store';
import { safeMdReadRefId } from './ref-id';

const log = createLogger('cognition.rule-pointers');

const DEFAULT_MAX_POINTERS = 3;
const MAX_POINTERS_LIMIT = 5;
const MAX_LINE_CHARS = 180;
const MAX_BLOCK_CHARS = 900;
const MAX_SCAN_RULES = 500;
const MAX_CONDITION_CHARS = 60;
const MAX_CONDITIONS_SHOWN = 2;
const MIN_TEXT_CHARS = 2;

export type RulePointerScope = OntologyMdTaskScope & { excludeRecordIds?: ReadonlySet<string> };

export interface RulePointer {
  recordId: string;
  moduleId: string;
  title: string;
  strength: 'required' | 'default' | 'suggestion' | 'logic';
  match: 'condition' | 'content' | 'semantic';
  score: number;
  applicableWhen: string[];
  forbiddenWhen: string[];
  /** Number of additional active task-visible rules in the same module not shown in this pointer slice. */
  moduleMoreCount?: number;
}

export interface RulePointerSelection {
  pointers: RulePointer[];
  /** false = 本体读失败；调用方不得据此断言「用户没有存过」 */
  complete: boolean;
  scanned: number;
  /** true = 达到扫描上限，可能还有未检查的规则；不能当作完整覆盖 */
  truncated: boolean;
}

export interface RulePointerSelectionWithSemantic extends RulePointerSelection {
  semanticPointers: RulePointer[];
  semanticDegraded?: boolean;
}

const COMMON_FILE_EXT_RE = /\.(?:md|markdown|txt|csv|tsv|xlsx?|docx?|pptx?|pdf|json|jsonl|ya?ml|xml|html?|log|py|ts|tsx|js|jsx|mjs|cjs|sh|sql)$/i;

function stripFilesystemDirectoryPrefixes(raw: string): string {
  return String(raw || '').replace(
    /(^|[\s:："'([{（【])((?:[A-Za-z]:[\\/]|(?:~|\.\.?)[\\/]|[\\/])(?:[^\s"'`<>|\\/，。！？；：）】》]+[\\/])+([^\s"'`<>|\\/，。！？；：）】》]+)[\\/]?)/g,
    (full, prefix: string, pathToken: string, leaf: string) => {
      if (pathToken.startsWith('//')) return full;
      const stem = leaf.replace(COMMON_FILE_EXT_RE, '');
      return `${prefix}${stem || leaf}`;
    },
  );
}

function cleanText(value: unknown, max = 200): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cjkBigramOverlapScore(haystack: string, turnText: string): number {
  const hay = haystack.toLowerCase();
  const query = turnText.toLowerCase();
  let score = 0;
  for (const seg of query.split(/[\s,，、；;。:：/\\|()（）\-_]+/)) {
    if (seg.length < 2) continue;
    if (hay.includes(seg)) {
      score += seg.length >= 3 ? 4 : 2;
      continue;
    }
    if (/[\u4e00-\u9fff]{3,}/.test(seg)) {
      for (let i = 0; i < seg.length - 1; i += 1) {
        const bg = seg.slice(i, i + 2);
        if (hay.includes(bg)) score += 1.5;
      }
    }
  }
  return score;
}

interface RankedMdPointer extends RulePointer {
  updatedAt: string;
}

export function selectOntologyMdRulePointers(
  userId: string,
  turnText: string | undefined,
  scope: RulePointerScope = {},
): RulePointerSelection {
  const cleanedTurn = stripFilesystemDirectoryPrefixes(String(turnText || ''));
  const normalizedTurn = normalizeOntologySearchText(cleanedTurn);
  if (normalizedTurn.length < MIN_TEXT_CHARS) {
    return { pointers: [], complete: true, scanned: 0, truncated: false };
  }

  const summaries = listOntologiesMd(userId, { includeArchived: false });
  const ranked: RankedMdPointer[] = [];
  const eligibleCountByModule = new Map<string, number>();
  let scanned = 0;
  let truncated = false;

  for (const summary of summaries) {
    if (truncated) break;
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const { meta, rules, entities } = doc.parsed;
    if (!ontologyMdVisibleToTask(meta, scope)) continue;

    // Entities mentioned in this turn can surface rules that reference them via [[wikilinks]].
    const mentionedEntities = new Set<string>();
    for (const ent of entities) {
      if (ent.name.length >= 2 && cleanedTurn.toLowerCase().includes(ent.name.toLowerCase())) {
        mentionedEntities.add(ent.name.toLowerCase());
      }
    }

    for (const rule of rules) {
      const botCheck = evaluateBotRuleCondition(rule.condition, scope.agentId);
      if (!botCheck.visible) continue;
      if (rule.unconditional || (botCheck.botScoped && !botCheck.effectiveCondition)) continue;
      if (scanned >= MAX_SCAN_RULES) {
        truncated = true;
        break;
      }
      scanned += 1;
      const recordId = safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId);
      if (scope.excludeRecordIds?.has(recordId)) continue;
      eligibleCountByModule.set(doc.id, (eligibleCountByModule.get(doc.id) ?? 0) + 1);

      const title = cleanText(rule.title, 120);
      const cond = cleanText(botCheck.effectiveCondition || rule.condition, 160);
      const body = cleanText(rule.body, 2_000);
      if (normalizeOntologySearchText(`${title} ${cond} ${body}`).length < MIN_TEXT_CHARS) continue;

      const moduleTitle = cleanText(meta.title, 120);
      const moduleDesc = cleanText(meta.description, 300);
      const fields = [doc.id, title, cond, body, moduleTitle, moduleDesc];
      let score = ontologySearchScore(fields, normalizedTurn);
      if (score <= 0) {
        const bgScore = cjkBigramOverlapScore(`${title} ${cond} ${body} ${moduleTitle} ${moduleDesc}`, cleanedTurn);
        if (bgScore >= 3) score = bgScore;
      }
      let match: RulePointer['match'] = cond && ontologySearchScore([cond], normalizedTurn) > 0 ? 'condition' : 'content';
      for (const link of rule.links) {
        if (!link.includes(':') && mentionedEntities.has(link.toLowerCase())) {
          score += 5;
          match = 'condition';
        }
      }
      if (score <= 0) continue;

      ranked.push({
        recordId,
        moduleId: doc.id,
        title: title || rule.title,
        strength: 'default',
        match,
        score,
        applicableWhen: cond ? [cond] : [],
        forbiddenWhen: rule.exception ? [cleanText(rule.exception, 120)] : [],
        updatedAt: meta.updatedAt || '',
      });
    }
  }

  ranked.sort((a, b) => b.score - a.score
    || b.updatedAt.localeCompare(a.updatedAt)
    || a.recordId.localeCompare(b.recordId));

  const selected = ranked.slice(0, DEFAULT_MAX_POINTERS);
  const shownByModule = new Map<string, number>();
  for (const pointer of selected) {
    shownByModule.set(pointer.moduleId, (shownByModule.get(pointer.moduleId) ?? 0) + 1);
  }

  return {
    pointers: selected.map((pointer) => {
      const more = (eligibleCountByModule.get(pointer.moduleId) ?? 0) - (shownByModule.get(pointer.moduleId) ?? 0);
      return {
        recordId: pointer.recordId,
        moduleId: pointer.moduleId,
        title: pointer.title,
        strength: pointer.strength,
        match: pointer.match,
        score: pointer.score,
        applicableWhen: pointer.applicableWhen,
        forbiddenWhen: pointer.forbiddenWhen,
        ...(more > 0 ? { moduleMoreCount: more } : {}),
      };
    }),
    complete: true,
    scanned,
    truncated,
  };
}

export function selectApplicableRulePointers(
  userId: string,
  turnText: string | undefined,
  scope: RulePointerScope = {},
): RulePointerSelection {
  try {
    return selectOntologyMdRulePointers(userId, turnText, scope);
  } catch (error) {
    log.warn('rule pointer selection failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
    return { pointers: [], complete: false, scanned: 0, truncated: false };
  }
}

export const DEFAULT_BEFORE_TURN_SEMANTIC_TIMEOUT_MS = 300;

export interface RulePointerSemanticOptions {
  p3Flags?: Partial<P3FeatureFlags> | null;
  embedTexts?: (texts: readonly string[]) => Promise<Array<number[] | null>>;
  useDefaultEmbedder?: boolean;
  /** Strict timeout for beforeTurn semantic embedding so first-turn latency stays bounded. */
  semanticTimeoutMs?: number;
  maxPointers?: number;
  maxSemanticPointers?: number;
}

interface HybridRuleCandidate extends HybridRankCandidate {
  pointer: RulePointer;
}

export async function selectApplicableRulePointersWithSemantic(
  userId: string,
  turnText: string | undefined,
  scope: RulePointerScope = {},
  options: RulePointerSemanticOptions = {},
): Promise<RulePointerSelectionWithSemantic> {
  if (!isP3FeatureEnabled('hybridRetrieval', options.p3Flags, { userId })) {
    const lexical = selectApplicableRulePointers(userId, turnText, scope);
    return { ...lexical, semanticPointers: [] };
  }

  try {
    const cleanedTurn = stripFilesystemDirectoryPrefixes(String(turnText || ''));
    const normalizedTurn = normalizeOntologySearchText(cleanedTurn);
    if (normalizedTurn.length < MIN_TEXT_CHARS) {
      return { pointers: [], semanticPointers: [], complete: true, scanned: 0, truncated: false };
    }
    if (isLightweightTurnText(cleanedTurn)) {
      const lexical = selectApplicableRulePointers(userId, turnText, scope);
      return { ...lexical, semanticPointers: [] };
    }

    const summaries = listOntologiesMd(userId, { includeArchived: false });
    const visibleDocs: OntologyMdDocument[] = [];
    const candidates: HybridRuleCandidate[] = [];
    const eligibleCountByModule = new Map<string, number>();
    let scanned = 0;
    let truncated = false;

    for (const summary of summaries) {
      if (truncated) break;
      const doc = readOntologyMd(userId, summary.id);
      if (!doc) continue;
      const { meta, rules, entities } = doc.parsed;
      // §3.1 Guardrail ②: scope filtering runs BEFORE ranking or graph diffusion.
      if (!ontologyMdVisibleToTask(meta, scope)) continue;
      visibleDocs.push(doc);

      const mentionedEntities = new Set<string>();
      for (const ent of entities) {
        if (ent.name.length >= 2 && cleanedTurn.toLowerCase().includes(ent.name.toLowerCase())) {
          mentionedEntities.add(ent.name.toLowerCase());
        }
      }

      for (const rule of rules) {
        const botCheck = evaluateBotRuleCondition(rule.condition, scope.agentId);
        if (!botCheck.visible) continue;
        if (rule.unconditional || (botCheck.botScoped && !botCheck.effectiveCondition)) continue;
        if (scanned >= MAX_SCAN_RULES) {
          truncated = true;
          break;
        }
        scanned += 1;
        const recordId = safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId);
        if (scope.excludeRecordIds?.has(recordId)) continue;
        eligibleCountByModule.set(doc.id, (eligibleCountByModule.get(doc.id) ?? 0) + 1);

        const title = cleanText(rule.title, 120);
        const cond = cleanText(botCheck.effectiveCondition || rule.condition, 160);
        const body = cleanText(rule.body, 2_000);
        if (normalizeOntologySearchText(`${title} ${cond} ${body}`).length < MIN_TEXT_CHARS) continue;

        const moduleTitle = cleanText(meta.title, 120);
        const moduleDesc = cleanText(meta.description, 300);
        const fields = [doc.id, title, cond, body, moduleTitle, moduleDesc];
        let lexicalScore = ontologySearchScore(fields, normalizedTurn);
        if (lexicalScore <= 0) {
          const bgScore = cjkBigramOverlapScore(`${title} ${cond} ${body} ${moduleTitle} ${moduleDesc}`, cleanedTurn);
          if (bgScore >= 3) lexicalScore = bgScore;
        }
        let match: RulePointer['match'] = cond && ontologySearchScore([cond], normalizedTurn) > 0 ? 'condition' : 'content';
        for (const link of rule.links) {
          if (!link.includes(':') && mentionedEntities.has(link.toLowerCase())) {
            lexicalScore += 5;
            match = 'condition';
          }
        }

        candidates.push({
          id: recordId,
          docId: doc.id,
          title: title || rule.title,
          text: `${moduleTitle} ${title} ${cond} ${body} ${rule.exception ? cleanText(rule.exception, 120) : ''}`.trim(),
          links: rule.links,
          baseScore: lexicalScore,
          updatedAt: meta.updatedAt || '',
          pointer: {
            recordId,
            moduleId: doc.id,
            title: title || rule.title,
            strength: 'default',
            match,
            score: lexicalScore,
            applicableWhen: cond ? [cond] : [],
            forbiddenWhen: rule.exception ? [cleanText(rule.exception, 120)] : [],
          },
        });
      }
    }

    if (!candidates.length) {
      return { pointers: [], semanticPointers: [], complete: true, scanned, truncated };
    }

    const maxPointers = Math.max(1, Math.min(options.maxPointers ?? DEFAULT_MAX_POINTERS, MAX_POINTERS_LIMIT));
    const maxSemantic = Math.max(0, Math.min(options.maxSemanticPointers ?? DEFAULT_MAX_POINTERS, MAX_POINTERS_LIMIT));

    const hybrid = await rankOntologyMdItemsHybrid(candidates, {
      userId,
      query: cleanedTurn,
      visibleDocs,
      maxItems: maxPointers + maxSemantic,
      embedTexts: options.embedTexts,
      useDefaultEmbedder: options.useDefaultEmbedder,
      semanticTimeoutMs: options.semanticTimeoutMs ?? DEFAULT_BEFORE_TURN_SEMANTIC_TIMEOUT_MS,
    });

    const primaryRanked = hybrid.items.slice(0, maxPointers);
    const secondaryRanked = hybrid.items
      .slice(maxPointers, maxPointers + maxSemantic)
      .filter((row) => row.semanticScore > 0 || row.graphScore > 0);

    const shownByModule = new Map<string, number>();
    for (const row of primaryRanked) {
      shownByModule.set(row.item.docId, (shownByModule.get(row.item.docId) ?? 0) + 1);
    }

    const toPointer = (row: (typeof hybrid.items)[number], forceSemantic: boolean): RulePointer => {
      const more = (eligibleCountByModule.get(row.item.docId) ?? 0) - (shownByModule.get(row.item.docId) ?? 0);
      const base = row.item.pointer;
      const match: RulePointer['match'] = forceSemantic || (row.bm25Score <= 0 && (base.score ?? 0) <= 0)
        ? 'semantic'
        : base.match;
      return {
        ...base,
        match,
        score: Number(row.score.toFixed(6)),
        ...(more > 0 ? { moduleMoreCount: more } : {}),
      };
    };

    return {
      pointers: primaryRanked.map((row) => toPointer(row, false)),
      semanticPointers: secondaryRanked.map((row) => toPointer(row, true)),
      ...(hybrid.semanticDegraded ? { semanticDegraded: true } : {}),
      complete: true,
      scanned,
      truncated,
    };
  } catch (error) {
    log.warn('hybrid rule pointer selection failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
    const lexical = selectApplicableRulePointers(userId, turnText, scope);
    return { ...lexical, semanticPointers: [], semanticDegraded: true };
  }
}

export function renderRulePointerLines(
  selection: Pick<RulePointerSelection, 'pointers'>,
  options: { maxPointers?: number; maxChars?: number } = {},
): string {
  const maxPointers = Math.max(1, Math.min(options.maxPointers ?? DEFAULT_MAX_POINTERS, MAX_POINTERS_LIMIT));
  const maxChars = options.maxChars ?? MAX_BLOCK_CHARS;
  const lines: string[] = [];
  const annotatedModules = new Set<string>();
  let used = 0;
  for (const pointer of selection.pointers.slice(0, maxPointers)) {
    const conditions = pointer.applicableWhen
      .slice(0, MAX_CONDITIONS_SHOWN)
      .map((condition) => cleanText(condition, MAX_CONDITION_CHARS))
      .join('; ');
    const moreHint = pointer.moduleMoreCount && pointer.moduleMoreCount > 0 && !annotatedModules.has(pointer.moduleId)
      ? `; +${pointer.moduleMoreCount} more in module`
      : '';
    if (moreHint) annotatedModules.add(pointer.moduleId);
    let line = `- ${pointer.title} (recordId: ${pointer.recordId}; module: ${pointer.moduleId}${moreHint}`
      + `${conditions ? `; applies_when: ${conditions}` : ''})`;
    if (line.length > MAX_LINE_CHARS) line = `${line.slice(0, MAX_LINE_CHARS - 1)}…`;
    const nextLength = used + (lines.length ? 1 : 0) + line.length;
    if (nextLength > maxChars) break;
    lines.push(line);
    used = nextLength;
  }
  return lines.join('\n');
}

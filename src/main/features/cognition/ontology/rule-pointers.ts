/** 普通回合的规则指针：词面命中只选「本轮明确适用」的本体规则；词面 0 命中时
 *  追加语义候选（未确认适用）。不读正文、不写回执；读取回执只能由
 *  cognition_ontology_query 真实读取时产生。 */
import { createLogger } from '../../../logger';
import { logErrorRef, maskId } from '../../../util/log-redact';
import type { OntologyDocument, OntologyModule, OntologyRule } from './model';
import { ontologyModuleVisibleToTask } from './query';
import { normalizeOntologySearchText, ontologySearchScore } from './search-text';
import { readOntologyDocument } from './service';
import { rankOntologyRuleCandidates, type OntologySemanticRankDeps } from './semantic-candidates';

const log = createLogger('cognition.rule-pointers');

const DEFAULT_MAX_POINTERS = 3;
const MAX_POINTERS_LIMIT = 5;
const MAX_LINE_CHARS = 180;
const MAX_BLOCK_CHARS = 900;
const MAX_SCAN_RULES = 500;
const MAX_CONDITION_CHARS = 60;
const MAX_CONDITIONS_SHOWN = 2;
const MIN_TEXT_CHARS = 2;
const SEMANTIC_POINTER_LIMIT = 2;

const STRENGTH_ORDER: Record<OntologyRule['strength'], number> = {
  required: 0, default: 1, suggestion: 2, logic: 3,
};

export interface RulePointerScope {
  projectId?: string;
  workspaceId?: string;
}

export interface RulePointer {
  recordId: string;
  moduleId: string;
  title: string;
  strength: OntologyRule['strength'];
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

interface RankedPointer extends RulePointer {
  updatedAt: string;
}

function cleanText(value: unknown, max = 200): string {
  return String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function usableConditions(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return values
    .map((value) => cleanText(value, 1000))
    .filter((value) => normalizeOntologySearchText(value).length >= MIN_TEXT_CHARS);
}

const COMMON_FILE_EXT_RE = /\.(?:md|markdown|txt|csv|tsv|xlsx?|docx?|pptx?|pdf|json|jsonl|ya?ml|xml|html?|log|py|ts|tsx|js|jsx|mjs|cjs|sh|sql)$/i;

/** 剥离本地文件路径的目录前缀（保留文件名词干），避免长路径目录词稀释词面覆盖率
 *  或让父目录名（如 `/Users/.../工作量统计/...`）误触发无关领域的规则指针。 */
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

function normalizePointerTurnText(raw: string | undefined): string {
  return normalizeOntologySearchText(stripFilesystemDirectoryPrefixes(String(raw || '')));
}

function pointerRuleEligibility(
  rule: OntologyRule,
  doc: OntologyDocument,
  scope: RulePointerScope,
  text: string,
): { module: OntologyModule; applicableWhen: string[]; forbiddenWhen: string[] } | undefined {
  if (rule.status !== 'active' || rule.access !== 'task' || rule.condition !== null) return undefined;
  const module = doc.records[rule.moduleId];
  if (!module || module.kind !== 'module' || module.status !== 'active'
    || !ontologyModuleVisibleToTask(module, scope)) return undefined;
  const applicableWhen = usableConditions(rule.applicableWhen);
  const forbiddenWhen = usableConditions(rule.forbiddenWhen);
  if (forbiddenWhen.some((condition) => text.includes(normalizeOntologySearchText(condition)))) return undefined;
  return { module, applicableWhen, forbiddenWhen };
}

function matchRule(
  rule: OntologyRule,
  module: OntologyModule,
  applicableWhen: string[],
  turnText: string,
): Pick<RulePointer, 'match' | 'score'> | undefined {
  if (applicableWhen.length) {
    let best = 0;
    for (const condition of applicableWhen) {
      const score = ontologySearchScore([turnText], condition);
      if (score > best) best = score;
    }
    return best > 0 ? { match: 'condition', score: best } : undefined;
  }
  // 真实创建链路（create_cognition target=ontology）不会单独填 applicableWhen，
  // 适用范围落在规则标题、正文与模块 scopeNote 中。按 query.ts 同口径拆槽传入
  // [rule.id, rule.name, body, scopeNote]，使标题槽（index 0..1）始终可走实体
  // 兜底，避免长正文（>100 字）被 search-text 的单值 100 字符门槛过滤归零。
  const name = cleanText(rule.name, 200);
  const body = cleanText(rule.conversationGuidance?.trim() || rule.requirement || '', 4_000);
  const scopeNote = cleanText(module.scopeNote || '', 400);
  if (normalizeOntologySearchText(`${name} ${body}`).length < MIN_TEXT_CHARS) return undefined;
  const fields: string[] = [cleanText(rule.id, 120), name, body];
  if (scopeNote) fields.push(scopeNote);
  const score = ontologySearchScore(fields, turnText);
  return score > 0 ? { match: 'content', score } : undefined;
}

/** 纯同步选择：同步缓存读 + O(规则数) 字符串运算，不阻塞模型首派发。 */
export function selectApplicableRulePointers(
  userId: string,
  turnText: string | undefined,
  scope: RulePointerScope = {},
): RulePointerSelection {
  const text = normalizePointerTurnText(turnText);
  if (text.length < MIN_TEXT_CHARS) return { pointers: [], complete: true, scanned: 0, truncated: false };
  try {
    const doc = readOntologyDocument(userId);
    const rules = Object.values(doc.records)
      .filter((record): record is OntologyRule => record.kind === 'rule');
    const ranked: RankedPointer[] = [];
    const eligibleCountByModule = new Map<string, number>();
    let scanned = 0;
    let truncated = false;
    for (const rule of rules) {
      if (scanned >= MAX_SCAN_RULES) { truncated = true; break; }
      scanned += 1;
      const eligibility = pointerRuleEligibility(rule, doc, scope, text);
      if (!eligibility) continue;
      eligibleCountByModule.set(rule.moduleId, (eligibleCountByModule.get(rule.moduleId) ?? 0) + 1);
      const decision = matchRule(rule, eligibility.module, eligibility.applicableWhen, text);
      if (!decision) continue;
      ranked.push({
        recordId: rule.id,
        moduleId: rule.moduleId,
        title: cleanText(rule.name, 120) || rule.id,
        strength: rule.strength,
        match: decision.match,
        score: decision.score,
        applicableWhen: eligibility.applicableWhen,
        forbiddenWhen: eligibility.forbiddenWhen,
        updatedAt: rule.updatedAt || '',
      });
    }
    ranked.sort((left, right) => right.score - left.score
      || STRENGTH_ORDER[left.strength] - STRENGTH_ORDER[right.strength]
      || right.updatedAt.localeCompare(left.updatedAt)
      || left.recordId.localeCompare(right.recordId));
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
  } catch (error) {
    log.warn('rule pointer selection failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
    return { pointers: [], complete: false, scanned: 0, truncated: false };
  }
}

export async function selectApplicableRulePointersWithSemantic(
  userId: string,
  turnText: string | undefined,
  scope: RulePointerScope = {},
  deps: OntologySemanticRankDeps = {},
): Promise<RulePointerSelectionWithSemantic> {
  const lexical = selectApplicableRulePointers(userId, turnText, scope);
  if (lexical.pointers.length > 0 || !lexical.complete) return { ...lexical, semanticPointers: [] };
  const text = normalizePointerTurnText(turnText);
  if (text.length < MIN_TEXT_CHARS) return { ...lexical, semanticPointers: [] };
  try {
    const doc = readOntologyDocument(userId);
    const rules = Object.values(doc.records)
      .filter((record): record is OntologyRule => record.kind === 'rule'
        && Boolean(pointerRuleEligibility(record, doc, scope, text)));
    const { candidates, degraded } = await rankOntologyRuleCandidates(userId, text, rules, { limit: SEMANTIC_POINTER_LIMIT }, deps);
    const eligibleCountByModule = new Map<string, number>();
    for (const rule of rules) {
      eligibleCountByModule.set(rule.moduleId, (eligibleCountByModule.get(rule.moduleId) ?? 0) + 1);
    }
    const shownByModule = new Map<string, number>();
    for (const candidate of candidates) {
      shownByModule.set(candidate.rule.moduleId, (shownByModule.get(candidate.rule.moduleId) ?? 0) + 1);
    }
    const semanticPointers = candidates.map((candidate) => {
      const eligibility = pointerRuleEligibility(candidate.rule, doc, scope, text);
      const more = (eligibleCountByModule.get(candidate.rule.moduleId) ?? 0) - (shownByModule.get(candidate.rule.moduleId) ?? 0);
      return {
        recordId: candidate.rule.id,
        moduleId: candidate.rule.moduleId,
        title: cleanText(candidate.rule.name, 120) || candidate.rule.id,
        strength: candidate.rule.strength,
        match: 'semantic' as const,
        score: candidate.score,
        applicableWhen: eligibility?.applicableWhen ?? [],
        forbiddenWhen: eligibility?.forbiddenWhen ?? [],
        ...(more > 0 ? { moduleMoreCount: more } : {}),
      };
    });
    return { ...lexical, semanticPointers, ...(degraded ? { semanticDegraded: true } : {}) };
  } catch (error) {
    log.warn('semantic rule pointer selection failed', { userId: maskId(userId), error: logErrorRef(error as Error) });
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

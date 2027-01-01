/**
 * Harness L1 context assembly from Markdown-first `ONTOLOGY.md` files.
 * Schedules rules automatically by applicability condition (no manual user standing switches):
 * - Unconditional rules (no specific trigger condition) -> loaded directly into L1 within budget.
 * - Conditional rules (e.g. `> 适用：制作对外演示 PPT 时`) -> emitted as a compact 1-line catalog
 *   (`title + condition + recordId`) so the model sees them immediately and expands full text
 *   via `cognition_ontology_query(recordId)` only when the turn matches.
 */
import * as fs from 'node:fs';
import { userOntologyDir } from '../../../paths';
import { ontologyMdTaskAssignmentMatches, type OntologyMdTaskScope } from './task-scope';
import { isP3FeatureEnabled, type P3FeatureFlags } from '../p3-feature-flags';
import { mmrSelect, rankOntologyMdItemsSync } from './hybrid-ranker';
import { hasAnyOntologyMd, listOntologiesMd, readOntologyMd } from './store';
import { serializeOntologyMd, splitFrontmatter, type OntologyMdDocument, type OntologyMdMeta } from './model';
import { mdCitationMarker, safeMdReadRefId } from './ref-id';

export const ONTOLOGY_MD_MAX_STANDING_RECORDS = 24;
export const ONTOLOGY_MD_MAX_STANDING_ITEM_CHARS = 360;
export const ONTOLOGY_MD_MAX_STANDING_TOTAL_CHARS = 3_200;
export const ONTOLOGY_MD_MAX_CATALOG_ITEMS = 30;
export const ONTOLOGY_MD_MAX_CATALOG_TOTAL_CHARS = 1_800;

export const MAX_STANDING_RECORDS = ONTOLOGY_MD_MAX_STANDING_RECORDS;
export const MAX_STANDING_ITEM_CHARS = ONTOLOGY_MD_MAX_STANDING_ITEM_CHARS;
export const MAX_STANDING_TOTAL_CHARS = ONTOLOGY_MD_MAX_STANDING_TOTAL_CHARS;

export interface OntologyMdCatalogEntry {
  recordId: string;
  moduleId: string;
  title: string;
  condition: string;
}

export interface StandingOntologyMdItem {
  recordId: string;
  moduleId: string;
  moduleName: string;
  kind: 'rule' | 'assertion';
  title: string;
  body: string;
  version: number;
  explicit: boolean;
  strength?: 'required' | 'default' | 'suggestion' | 'logic';
  updatedAt: string;
}

export interface StandingOntologyMdSelection {
  items: StandingOntologyMdItem[];
  catalog?: OntologyMdCatalogEntry[];
  promptBlock: string;
  truncated: boolean;
  totalEligible: number;
}

export type StandingOntologyItem = StandingOntologyMdItem;
export type StandingOntologySelection = StandingOntologyMdSelection;

export function renderStandingOntologyPromptBlock(items: readonly StandingOntologyMdItem[]): string {
  return renderHarnessL1Block(items, []);
}

export interface StandingOntologyMdOptions {
  excludeRecordIds?: ReadonlySet<string>;
  maxRecords?: number;
  maxTotalChars?: number;
  p3Flags?: Partial<P3FeatureFlags> | null;
  turnText?: string;
}

export function selectStandingOntologyRecords(
  userId: string,
  context: OntologyMdTaskScope = {},
  options: StandingOntologyMdOptions = {},
): StandingOntologyMdSelection {
  try {
    return selectStandingOntologyMd(userId, context, options);
  } catch {
    return { items: [], catalog: [], promptBlock: '', truncated: false, totalEligible: 0 };
  }
}

function cleanText(value: unknown, max: number): string {
  const normalized = String(value ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (normalized.length <= max) return normalized;
  return `${normalized.slice(0, Math.max(0, max - 1))}…`;
}

function renderHarnessL1Block(
  items: readonly StandingOntologyMdItem[],
  catalog: readonly OntologyMdCatalogEntry[],
): string {
  const blocks: string[] = [];
  if (items.length) {
    const lines = items.map((item) => `- ${item.title}: ${item.body} ${mdCitationMarker(item.moduleId, item.recordId, item.version)}`);
    blocks.push([
      '### Ontology general rules (always applicable in this scope)',
      'Follow these general rules directly unless the current user message explicitly overrides them. When one of them materially shapes your answer, copy its [[ontology:…]] marker exactly into the answer:',
      ...lines,
    ].join('\n'));
  }
  if (catalog.length) {
    const lines = catalog.map((entry) => (
      entry.condition
        ? `- ${entry.title}（适用：${entry.condition}） [recordId: ${entry.recordId}]`
        : `- ${entry.title} [recordId: ${entry.recordId}]`
    ));
    blocks.push([
      '### Ontology conditional rules catalog (read on demand)',
      'When the current turn matches any condition below (even if the user did not explicitly mention rules or preferences), you MUST call `cognition_ontology_query` with its `recordId` before answering or producing deliverables, and follow all matching requirements:',
      ...lines,
    ].join('\n'));
  }
  return blocks.join('\n\n');
}

export function evaluateBotRuleCondition(
  condition: string,
  agentId?: string,
): { visible: boolean; effectiveCondition: string; botScoped: boolean } {
  const raw = String(condition || '').trim();
  if (!raw) return { visible: true, effectiveCondition: '', botScoped: false };
  const botTagRe = /\bbot\s*[:=]\s*([A-Za-z0-9_.-]+(?:\s*,\s*[A-Za-z0-9_.-]+)*)/gi;
  const targetBots: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = botTagRe.exec(raw)) !== null) {
    for (const part of match[1].split(',')) {
      const id = part.trim();
      if (id) targetBots.push(id);
    }
  }
  if (!targetBots.length) {
    return { visible: true, effectiveCondition: raw, botScoped: false };
  }
  const currentAgent = typeof agentId === 'string' ? agentId.trim() : '';
  const visible = Boolean(currentAgent && targetBots.includes(currentAgent));
  const stripped = raw
    .replace(botTagRe, '')
    .replace(/^[\s;；,，、|/-]+|[\s;；,，、|/-]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  return { visible, effectiveCondition: stripped, botScoped: true };
}

/** Task reads and receipt validation must use the same BOT scope as the standing catalog.
 * Never change the cached owner document, or return its unfiltered Markdown on expansion. */
export function projectOntologyMdForBot(doc: OntologyMdDocument, agentId?: string): OntologyMdDocument {
  const rules = doc.parsed.rules.filter(rule => evaluateBotRuleCondition(rule.condition, agentId).visible);
  if (rules.length === doc.parsed.rules.length) return doc;
  const titles = new Set(rules.map(rule => rule.title));
  const edges = doc.parsed.edges.filter(edge => edge.sourceKind !== 'rule' || titles.has(edge.source));
  const raw = serializeOntologyMd({ ...doc.parsed, rules });
  return { ...doc, raw, parsed: { ...doc.parsed, rules, edges, body: splitFrontmatter(raw).body } };
}

export function ontologyMdVisibleToTask(meta: Pick<OntologyMdMeta, 'id' | 'status' | 'access' | 'scope' | 'scopeId'>, context: OntologyMdTaskScope = {}): boolean {
  if (meta.status !== 'active' || meta.access !== 'task' || !ontologyMdTaskAssignmentMatches(meta.id, context)) return false;
  if (meta.scope === 'personal') return true;
  const scopeId = typeof meta.scopeId === 'string' ? meta.scopeId.trim() : '';
  if (meta.scope === 'project') {
    const projectId = typeof context.projectId === 'string' ? context.projectId.trim() : '';
    return Boolean(scopeId && projectId && scopeId === projectId);
  }
  if (meta.scope === 'workspace') {
    const workspaceId = typeof context.workspaceId === 'string' ? context.workspaceId.trim() : '';
    return Boolean(scopeId && workspaceId && scopeId === workspaceId);
  }
  return false;
}

/**
 * One-way authority switch: once any `ONTOLOGY.md` exists for the user, Markdown is the only
 * runtime source of truth. Legacy `cognition-store.json` is a read-only archive from then on;
 * unrelated legacy writes (skill pointers, candidates, space cleanup) must never flip reads back.
 */
export function shouldPreferOntologyMdForStanding(userId: string): boolean {
  return hasAnyOntologyMd(userId);
}

export function selectStandingOntologyMd(
  userId: string,
  context: OntologyMdTaskScope = {},
  options: StandingOntologyMdOptions = {},
): StandingOntologyMdSelection {
  const maxRecords = Math.max(1, options.maxRecords ?? ONTOLOGY_MD_MAX_STANDING_RECORDS);
  const maxTotalChars = Math.max(200, options.maxTotalChars ?? ONTOLOGY_MD_MAX_STANDING_TOTAL_CHARS);
  const list = listOntologiesMd(userId, { includeArchived: false });
  const useHybrid = isP3FeatureEnabled('hybridRetrieval', options.p3Flags, { userId });

  const visibleDocs: OntologyMdDocument[] = [];
  const candidates: StandingOntologyMdItem[] = [];
  const catalogCandidates: Array<OntologyMdCatalogEntry & { links?: readonly string[] }> = [];
  const ruleLinksById = new Map<string, readonly string[]>();

  for (const summary of list) {
    const doc = readOntologyMd(userId, summary.id);
    if (!doc) continue;
    const { parsed } = doc;
    // §3.1 Guardrail ②: deterministic scope filtering BEFORE any ranking or MMR selection.
    if (!ontologyMdVisibleToTask(parsed.meta, context)) continue;
    visibleDocs.push(doc);

    for (const rule of parsed.rules) {
      const title = cleanText(rule.title, 80);
      if (!title) continue;
      const botCheck = evaluateBotRuleCondition(rule.condition, context.agentId);
      if (!botCheck.visible) continue;
      const recordId = safeMdReadRefId('rule', doc.id, rule.title, rule.anchorId);
      if (options.excludeRecordIds?.has(recordId)) continue;
      ruleLinksById.set(recordId, rule.links);
      const isUnconditionalForScope = rule.unconditional || (botCheck.botScoped && !botCheck.effectiveCondition);
      if (!isUnconditionalForScope) {
        catalogCandidates.push({
          recordId,
          moduleId: doc.id,
          title,
          condition: cleanText(botCheck.effectiveCondition || rule.condition, 100),
          ...(rule.links.length ? { links: rule.links } : {}),
        });
        continue;
      }
      const req = cleanText(rule.body, ONTOLOGY_MD_MAX_STANDING_ITEM_CHARS);
      const exc = cleanText(rule.exception, 100);
      const combined = exc ? `${req}（例外：${exc}）` : req;
      const body = cleanText(combined || title, ONTOLOGY_MD_MAX_STANDING_ITEM_CHARS);
      if (!body) continue;
      candidates.push({
        recordId,
        moduleId: doc.id,
        moduleName: cleanText(parsed.meta.title, 80) || doc.id,
        kind: 'rule',
        title,
        body,
        version: parsed.meta.version,
        explicit: true,
        strength: 'required',
        updatedAt: parsed.meta.updatedAt,
      });
    }
  }

  if (useHybrid) {
    const turnQuery = String(options.turnText || '').trim();
    const standingLineCost = (item: StandingOntologyMdItem) =>
      item.title.length + item.body.length + item.recordId.length + item.moduleId.length + 32;
    const catalogLineCost = (entry: OntologyMdCatalogEntry) =>
      entry.title.length + entry.condition.length + entry.recordId.length + 24;

    const items: StandingOntologyMdItem[] = turnQuery
      ? rankOntologyMdItemsSync(
          candidates.map((item, idx) => ({
            id: item.recordId,
            docId: item.moduleId,
            title: item.title,
            text: `${item.title} ${item.body}`,
            links: ruleLinksById.get(item.recordId),
            baseScore: Math.max(0.01, (candidates.length - idx) / Math.max(1, candidates.length)),
            charCost: standingLineCost(item),
            updatedAt: item.updatedAt,
            _item: item,
          })),
          {
            query: turnQuery,
            visibleDocs,
            maxItems: maxRecords,
            maxTotalChars,
            includeUnmatched: true,
          },
        ).map((r) => r.item._item)
      : mmrSelect(
          candidates.map((item, idx) => ({
            id: item.recordId,
            text: `${item.title} ${item.body}`,
            score: (candidates.length - idx) / Math.max(1, candidates.length),
            charCost: standingLineCost(item),
            _item: item,
          })),
          { maxItems: maxRecords, maxTotalChars },
        ).map((picked) => picked._item);

    const cleanCatalog = (entry: OntologyMdCatalogEntry & { links?: readonly string[] }): OntologyMdCatalogEntry => ({
      recordId: entry.recordId,
      moduleId: entry.moduleId,
      title: entry.title,
      condition: entry.condition,
    });

    const catalog: OntologyMdCatalogEntry[] = turnQuery
      ? rankOntologyMdItemsSync(
          catalogCandidates.map((entry, idx) => ({
            id: entry.recordId,
            docId: entry.moduleId,
            title: entry.title,
            text: `${entry.title} ${entry.condition}`,
            links: entry.links,
            baseScore: Math.max(0.01, (catalogCandidates.length - idx) / Math.max(1, catalogCandidates.length)),
            charCost: catalogLineCost(entry),
            _entry: cleanCatalog(entry),
          })),
          {
            query: turnQuery,
            visibleDocs,
            maxItems: ONTOLOGY_MD_MAX_CATALOG_ITEMS,
            maxTotalChars: ONTOLOGY_MD_MAX_CATALOG_TOTAL_CHARS,
            includeUnmatched: true,
          },
        ).map((r) => r.item._entry)
      : mmrSelect(
          catalogCandidates.map((entry, idx) => ({
            id: entry.recordId,
            text: `${entry.title} ${entry.condition}`,
            score: (catalogCandidates.length - idx) / Math.max(1, catalogCandidates.length),
            charCost: catalogLineCost(entry),
            _entry: cleanCatalog(entry),
          })),
          { maxItems: ONTOLOGY_MD_MAX_CATALOG_ITEMS, maxTotalChars: ONTOLOGY_MD_MAX_CATALOG_TOTAL_CHARS },
        ).map((picked) => picked._entry);

    return {
      items,
      catalog,
      promptBlock: renderHarnessL1Block(items, catalog),
      truncated: items.length < candidates.length || catalog.length < catalogCandidates.length,
      totalEligible: candidates.length,
    };
  }

  const items: StandingOntologyMdItem[] = [];
  let usedChars = 0;
  for (const item of candidates) {
    if (items.length >= maxRecords) break;
    const lineCost = item.title.length + item.body.length + item.recordId.length + item.moduleId.length + 32;
    if (items.length > 0 && usedChars + lineCost > maxTotalChars) break;
    items.push(item);
    usedChars += lineCost;
  }

  const catalog: OntologyMdCatalogEntry[] = [];
  let catalogChars = 0;
  for (const entry of catalogCandidates) {
    if (catalog.length >= ONTOLOGY_MD_MAX_CATALOG_ITEMS) break;
    const cost = entry.title.length + entry.condition.length + entry.recordId.length + 24;
    if (catalog.length > 0 && catalogChars + cost > ONTOLOGY_MD_MAX_CATALOG_TOTAL_CHARS) break;
    catalog.push({
      recordId: entry.recordId,
      moduleId: entry.moduleId,
      title: entry.title,
      condition: entry.condition,
    });
    catalogChars += cost;
  }

  return {
    items,
    catalog,
    promptBlock: renderHarnessL1Block(items, catalog),
    truncated: items.length < candidates.length || catalog.length < catalogCandidates.length,
    totalEligible: candidates.length,
  };
}

export function ontologyMdRootExists(userId: string): boolean {
  return fs.existsSync(userOntologyDir(userId));
}

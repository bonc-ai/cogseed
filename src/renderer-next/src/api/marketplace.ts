import { z } from 'zod';
import { invokeContract } from './bridge';

export type MarketplaceKind = 'agent' | 'skill';

/** Rows come from the same Hub catalog used by the classic marketplace pages. Only the fields
 *  consumed by the React catalog are typed; the rest stay reachable through passthrough. */
export const marketplaceCategorySchema = z.object({
  code: z.string(),
  name_zh: z.string().optional(),
  name_en: z.string().optional(),
  name_ja: z.string().optional(),
  name_pt: z.string().optional(),
  sort_order: z.number().optional(),
}).passthrough();
export type MarketplaceCategory = z.output<typeof marketplaceCategorySchema>;

const optionalUnknownArray = z.array(z.unknown()).nullish();

export const marketplaceCatalogRowSchema = z.object({
  id: z.string(),
  name: z.string(),
  /** Real Hub catalog rows (2026-12-24) carry this single description field only;
   *  description_zh / description_en are optional legacy/client-side shapes. */
  description: z.string().optional(),
  description_zh: z.string().optional(),
  description_en: z.string().optional(),
  category: z.string().optional(),
  icon: z.string().optional(),
  color: z.string().optional(),
  version: z.string().optional(),
  create_uid: z.string().optional(),
  download_count: z.number().optional(),
  published_at: z.number().optional(),
  updated_at: z.number().optional(),
  tags: optionalUnknownArray,
  examples: optionalUnknownArray,
  example_prompts: optionalUnknownArray,
  does: optionalUnknownArray,
  skill_refs: optionalUnknownArray,
  skill_list: optionalUnknownArray,
  bundled_skills: optionalUnknownArray,
  builtin_refs: optionalUnknownArray,
  status: z.string().optional(),
  min_app_version: z.string().optional(),
  minAppVersion: z.string().optional(),
  min_version: z.string().optional(),
  minVersion: z.string().optional(),
  min_pc_version: z.string().optional(),
  minPcVersion: z.string().optional(),
  appUpdateRequired: z.boolean().optional(),
  currentAppVersion: z.string().optional(),
  default_install: z.union([z.boolean(), z.number()]).optional(),
  is_open_source: z.union([z.boolean(), z.number()]).optional(),
  artifact: z.unknown().optional(),
}).passthrough();
export type MarketplaceCatalogRow = z.output<typeof marketplaceCatalogRowSchema>;

const pageResponseSchema = z.object({
  list: z.array(marketplaceCatalogRowSchema),
  total: z.number().optional(),
}).passthrough();

export type MarketplaceCatalogPage = { list: MarketplaceCatalogRow[]; total: number };

export const MARKETPLACE_PAGE_SIZE = 50;
const MARKETPLACE_MAX_PAGES = 10;

function channelFor(kind: MarketplaceKind): string {
  return kind === 'agent' ? 'marketplace.listAgents' : 'marketplace.listSkills';
}

export async function readMarketplaceCatalogPage(
  kind: MarketplaceKind,
  opts: { page?: number; size?: number; category?: string; q?: string } = {},
): Promise<MarketplaceCatalogPage> {
  const response = await invokeContract({ channel: channelFor(kind), result: pageResponseSchema }, {
    page: opts.page ?? 1,
    size: opts.size ?? MARKETPLACE_PAGE_SIZE,
    ...(opts.category ? { category: opts.category } : {}),
    ...(opts.q ? { q: opts.q } : {}),
  });
  return { list: response.list, total: response.total ?? response.list.length };
}

/** Fetch the whole catalog (same paging behaviour as the classic S4 pages, 50 rows × max 10 pages). */
export async function readMarketplaceCatalog(
  kind: MarketplaceKind,
  opts: { category?: string; q?: string } = {},
): Promise<MarketplaceCatalogPage> {
  const list: MarketplaceCatalogRow[] = [];
  let total = 0;
  for (let page = 1; page <= MARKETPLACE_MAX_PAGES; page += 1) {
    const response = await readMarketplaceCatalogPage(kind, { ...opts, page, size: MARKETPLACE_PAGE_SIZE });
    list.push(...response.list);
    total = response.total;
    if (response.list.length < MARKETPLACE_PAGE_SIZE || list.length >= total) break;
  }
  return { list, total };
}

export async function readMarketplaceCategories(): Promise<MarketplaceCategory[]> {
  const response = await invokeContract({
    channel: 'marketplace.categories',
    result: z.object({ list: z.array(marketplaceCategorySchema) }).passthrough(),
  }, { local_only: true });
  return response.list;
}

/** Opening the catalog asks main to run its frequency-gated install reconcile check. */
export async function requestMarketplaceCheck(): Promise<void> {
  await invokeContract({
    channel: 'marketplace.requestCheck',
    result: z.object({ accepted: z.boolean().optional() }).passthrough(),
  }, {});
}

export function marketplaceDescription(
  row: Pick<MarketplaceCatalogRow, 'description' | 'description_zh' | 'description_en'>,
  lang: string,
): string {
  if (lang === 'zh') return row.description_zh || row.description_en || row.description || '';
  return row.description_en || row.description_zh || row.description || '';
}

export function marketplaceCategoryLabel(category: MarketplaceCategory | undefined, lang: string): string {
  if (!category) return '';
  const local = lang === 'zh' ? category.name_zh
    : lang === 'ja' ? category.name_ja
      : lang === 'pt' ? category.name_pt
        : category.name_en;
  return local || category.name_en || category.name_zh || category.code;
}

export function marketplaceStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(Boolean);
}

/** Same shape accepted by the classic `catalogExamples` helper: strings or `{prompt|text}`. */
export function marketplaceExampleTexts(
  row: Pick<MarketplaceCatalogRow, 'examples' | 'example_prompts'>,
  fallback: string,
): string[] {
  const raw = row.examples ?? row.example_prompts;
  const list = (Array.isArray(raw) ? raw : []).flatMap((entry) => {
    if (typeof entry === 'string') return [entry];
    if (entry && typeof entry === 'object') {
      const record = entry as Record<string, unknown>;
      const text = record.prompt ?? record.text;
      return typeof text === 'string' ? [text] : [];
    }
    return [];
  }).map(text => text.trim()).filter(Boolean).slice(0, 5);
  if (list.length) return list;
  const generic = fallback.trim();
  return generic ? [generic] : [];
}

function refLabel(value: unknown, builtin = false): string {
  if (typeof value === 'string') {
    const text = value.trim();
    return builtin ? text.replace(/^builtin:/, '') : text;
  }
  if (!value || typeof value !== 'object') return '';
  const record = value as Record<string, unknown>;
  const raw = record.name ?? record.label ?? record.content_id ?? record.id;
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  return builtin ? text.replace(/^builtin:/, '') : text;
}

/** Labels shown in the detail dialog's "skills this agent will use" list (no IPC needed). */
export function marketplaceSkillLabels(
  row: Pick<MarketplaceCatalogRow, 'skill_refs' | 'skill_list' | 'bundled_skills' | 'builtin_refs'>,
): string[] {
  const labels: string[] = [];
  const add = (value: string) => {
    if (value && !labels.includes(value)) labels.push(value);
  };
  for (const item of Array.isArray(row.skill_refs) ? row.skill_refs : []) add(refLabel(item));
  for (const item of Array.isArray(row.skill_list) ? row.skill_list : []) add(refLabel(item));
  for (const item of Array.isArray(row.bundled_skills) ? row.bundled_skills : []) add(refLabel(item));
  for (const item of Array.isArray(row.builtin_refs) ? row.builtin_refs : []) add(refLabel(item, true));
  return labels;
}

export interface MarketplaceInstalledState {
  enabled: boolean;
  version?: string;
  publishedAt?: number;
  updatedAt?: number;
}

export type MarketplaceInstalledMap = Record<string, MarketplaceInstalledState>;

function versionTokens(value: string | undefined): Array<string | number> {
  if (typeof value !== 'string') return [];
  const text = value.trim();
  if (!text) return [];
  return text.replace(/^v/i, '').split(/[.+_-]/).filter(Boolean)
    .map(part => (/^\d+$/.test(part) ? Number(part) : part.toLowerCase()));
}

export function compareMarketplaceVersions(a: string | undefined, b: string | undefined): number {
  const aa = versionTokens(a);
  const bb = versionTokens(b);
  if (!aa.length || !bb.length) return 0;
  const length = Math.max(aa.length, bb.length);
  for (let index = 0; index < length; index += 1) {
    const x = aa[index] ?? 0;
    const y = bb[index] ?? 0;
    if (x === y) continue;
    if (typeof x === 'number' && typeof y === 'number') return x > y ? 1 : -1;
    return String(x).localeCompare(String(y), undefined, { numeric: true, sensitivity: 'base' });
  }
  return 0;
}

export function marketplaceUpdateAvailable(
  row: Pick<MarketplaceCatalogRow, 'version' | 'published_at' | 'updated_at'>,
  installed: MarketplaceInstalledState | undefined,
): boolean {
  if (!installed) return false;
  if (compareMarketplaceVersions(row.version, installed.version) > 0) return true;
  const remote = row.updated_at ?? row.published_at;
  const local = installed.updatedAt ?? installed.publishedAt;
  return typeof remote === 'number' && typeof local === 'number'
    && Number.isFinite(remote) && Number.isFinite(local) && remote > local;
}

const installedSkillSchema = z.object({
  id: z.string(),
  source: z.string().optional(),
  enabled: z.boolean().optional(),
  version: z.string().optional(),
  marketplace_published_at: z.number().optional(),
  marketplace_updated_at: z.number().optional(),
}).passthrough();

const installedAgentSchema = z.object({
  agent_id: z.string(),
  source: z.string().optional(),
  enabled: z.boolean().optional(),
  version: z.string().optional(),
  marketplace_published_at: z.number().optional(),
  marketplace_updated_at: z.number().optional(),
}).passthrough();

const marketplaceSources = new Set(['marketplace', 'platform', 'builtin']);

function installedEntry(row: {
  enabled?: boolean; version?: string;
  marketplace_published_at?: number; marketplace_updated_at?: number;
}): MarketplaceInstalledState {
  return {
    enabled: row.enabled !== false,
    ...(row.version ? { version: row.version } : {}),
    ...(typeof row.marketplace_published_at === 'number' ? { publishedAt: row.marketplace_published_at } : {}),
    ...(typeof row.marketplace_updated_at === 'number' ? { updatedAt: row.marketplace_updated_at } : {}),
  };
}

/** Read where the current user already has the Hub installs. It mirrors the classic
 *  `_mpRefreshInstalledState` seam (same `agents.list`/`skills.list` calls), so installed badges
 *  and update discovery use the main process's canonical local state rather than UI memory. */
export async function readInstalledMarketplaceState(kind: MarketplaceKind): Promise<MarketplaceInstalledMap> {
  if (kind === 'skill') {
    const response = await invokeContract({
      channel: 'skills.list',
      result: z.object({ skills: z.array(installedSkillSchema) }).passthrough(),
    }, {});
    const state: MarketplaceInstalledMap = {};
    for (const row of response.skills) {
      if (row.source && !marketplaceSources.has(row.source)) continue;
      state[row.id] = installedEntry(row);
    }
    return state;
  }
  const response = await invokeContract({
    channel: 'agents.list',
    result: z.object({ agents: z.array(installedAgentSchema) }).passthrough(),
  }, {});
  const state: MarketplaceInstalledMap = {};
  for (const row of response.agents) {
    if (row.source && !marketplaceSources.has(row.source)) continue;
    state[row.agent_id] = installedEntry(row);
  }
  return state;
}

const marketplaceInstallResultSchema = z.object({
  ok: z.boolean().optional(),
  id: z.string().optional(),
  error: z.string().optional(),
  code: z.union([z.string(), z.number()]).optional(),
  marketplaceKind: z.string().optional(),
  marketplaceId: z.string().optional(),
  marketplaceName: z.string().optional(),
  marketplaceReason: z.string().optional(),
  marketplaceAppUpdateRequired: z.boolean().optional(),
  marketplaceMinAppVersion: z.string().optional(),
  marketplaceCurrentAppVersion: z.string().optional(),
  qualityReport: z.unknown().optional(),
  promotionReasons: z.array(z.string()).optional(),
  blockRule: z.string().optional(),
  securityBlocked: z.boolean().optional(),
  securityUnavailable: z.boolean().optional(),
  securityOverridable: z.boolean().optional(),
  securityScan: z.unknown().optional(),
  securityRuleIds: z.array(z.string()).optional(),
  details: z.unknown().optional(),
}).passthrough();
export type MarketplaceInstallResult = z.output<typeof marketplaceInstallResultSchema>;

function installFreshness(row: MarketplaceCatalogRow) {
  const minApp = row.min_app_version ?? row.minAppVersion;
  const minVersion = row.min_version ?? row.minVersion;
  const minPc = row.min_pc_version ?? row.minPcVersion;
  return {
    version: row.version ?? '',
    published_at: row.published_at ?? 0,
    ...(typeof row.updated_at === 'number' ? { updated_at: row.updated_at } : {}),
    ...(minApp ? { min_app_version: minApp } : {}),
    ...(minVersion ? { min_version: minVersion } : {}),
    ...(minPc ? { min_pc_version: minPc } : {}),
  };
}

/** Install one catalog row through the existing marketplace channels. Failures stay in the
 *  returned envelope so the UI can show the structured reason (disabled content, app version,
 *  security verdict) instead of flattening it to a throw. */
export async function installMarketplaceContent(
  kind: MarketplaceKind,
  row: MarketplaceCatalogRow,
  options: { acceptSecurityRisk?: boolean } = {},
): Promise<MarketplaceInstallResult> {
  return invokeContract({
    channel: kind === 'agent' ? 'marketplace.installAgent' : 'marketplace.installSkill',
    result: marketplaceInstallResultSchema,
    acceptFailure: true,
  }, {
    id: row.id, name: row.name, ...installFreshness(row),
    ...(options.acceptSecurityRisk === true ? { acceptSecurityRisk: true } : {}),
  });
}

export async function uninstallMarketplaceContent(kind: MarketplaceKind, id: string): Promise<void> {
  await invokeContract({
    channel: kind === 'agent' ? 'marketplace.uninstallAgent' : 'marketplace.uninstallSkill',
    result: z.object({ ok: z.boolean().optional(), id: z.string().optional() }).passthrough(),
  }, { id });
}

export async function setMarketplaceContentEnabled(
  kind: MarketplaceKind, id: string, enabled: boolean,
): Promise<boolean> {
  const result = kind === 'agent'
    ? await invokeContract({
      channel: 'agents.setEnabled',
      result: z.object({ ok: z.literal(true), enabled: z.boolean() }).passthrough(),
    }, { agent_id: id, enabled })
    : await invokeContract({
      channel: 'skills.setEnabled',
      result: z.object({ ok: z.literal(true), enabled: z.boolean() }).passthrough(),
    }, { id, enabled });
  return result.enabled;
}

const dependencyItemSchema = z.object({
  id: z.string(), kind: z.string(), action: z.string(), name: z.string().optional(),
}).passthrough();

const agentInstallPlanSchema = z.object({
  items: z.array(dependencyItemSchema),
  readiness: z.string(),
  appUpdateRequired: z.boolean().optional(),
  minAppVersion: z.string().optional(),
}).passthrough();
export type MarketplaceAgentInstallPlan = z.output<typeof agentInstallPlanSchema>;

/** Read-only dependency preview used before installing an Agent (blocked dependencies and
 *  client-version gate). Installing itself still plans and validates in main. */
export async function readMarketplaceAgentInstallPlan(row: MarketplaceCatalogRow): Promise<MarketplaceAgentInstallPlan> {
  return invokeContract({
    channel: 'marketplace.agentInstallPlan',
    result: agentInstallPlanSchema,
  }, { id: row.id, ...installFreshness(row) });
}

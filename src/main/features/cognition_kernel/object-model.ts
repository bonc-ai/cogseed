/**
 * cognition_kernel/object-model — 统一认知库的对象模型。
 *
 * 知识只有两个永久家：
 *   ontology（陈述性：结构化本体记录 + 扁平 assertion/rule）
 *   skill（程序性：SKILL 正文留磁盘，本体只存描述/指针）
 * 旧 7 家经 home-aliases 归一；退役 home 只读保留、写路径拒绝。
 *
 * 生命周期语义吸收自 recall 资产线（版本链/软删/并入去向），断言语义吸收自
 * po v2 的 PoValue（asOf/verified/restricted/groupId+fieldName 槽位）。
 */

import type { CandidatePool, ContentHome, DeltaEvidenceRef, DeltaTarget } from './types';
import { resolveHome } from './home-aliases';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type OpaqueOntologyDocument = Record<string, any> & {
  schemaVersion?: number;
  ownerId?: string;
  revision?: number;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  records: Record<string, any>;
};

export type CognitionObjectKind = 'assertion' | 'rule' | 'bundle';
export type BundleKind = 'template' | 'method';
export type CognitionObjectStatus = 'active' | 'paused' | 'archived' | 'deleted';

/** 家注册表条目：判据文案 + 落池 + 存储映射，全部是数据（可加自定义家，不改代码）。 */
export interface HomeRegistryEntry {
  /** 家 id（内置两家 = ContentHome 字面量；自定义家是合法 id 串）。 */
  home: string;
  label: string;
  definition: string;
  examples: string[];
  pool: CandidatePool;
  /** 单一默认存储映射；缺省 = 不进统一库（如 skill，正文走磁盘）。 */
  store?: { kind: CognitionObjectKind; bundleKind?: BundleKind };
  /** 一家可承载的多种对象形态（ontology: assertion+rule）。 */
  stores?: { kind: CognitionObjectKind; bundleKind?: BundleKind }[];
  builtin?: true;
}

/** 内置归属：出厂默认的判据、落池位置与存储形态。 */
export const DEFAULT_HOME_REGISTRY: readonly HomeRegistryEntry[] = [
  {
    home: 'ontology',
    label: '本体',
    definition: '一切陈述性知识：事实、规则、偏好、概念、关系，以及技能的描述与指针。',
    examples: ['我负责本体与认知资产模块', '对外报价不要承诺交期', '认知资产内容模板（技能描述指针）'],
    pool: 'ontology',
    store: { kind: 'assertion' },
    stores: [{ kind: 'assertion' }, { kind: 'rule' }],
    builtin: true,
  },
  {
    home: 'skill',
    label: 'SKILL',
    definition: '可执行体：流程、模板、范例与技能正文；正文随技能包留磁盘目录。',
    examples: ['整理材料五步法：先分类→合并→标注→复核→输出清单', '周报按进展/风险/下周计划三段写'],
    pool: 'recall',
    builtin: true,
  },
];

export const BUILTIN_HOME_IDS: readonly string[] = DEFAULT_HOME_REGISTRY.map((entry) => entry.home);

export function findHomeEntry(homes: readonly HomeRegistryEntry[], home: string): HomeRegistryEntry | undefined {
  return homes.find((entry) => entry.home === home);
}

/** 家 → 默认存储映射（按注册表）；无 store 或退役 → null。 */
export function storeShapeForHomes(
  homes: readonly HomeRegistryEntry[],
  home: string,
): { kind: CognitionObjectKind; bundleKind?: BundleKind } | null {
  const resolved = resolveHome(home);
  if (resolved === 'retired') return null;
  const entry = findHomeEntry(homes, resolved ?? home);
  if (!entry) return null;
  const shape = entry.stores?.[0] ?? entry.store;
  return shape ? { ...shape } : null;
}

/** 按 delta 的目标形态选存储映射；无 kind 时取该家首个形态。 */
export function storeShapeForDelta(
  homes: readonly HomeRegistryEntry[],
  target: Pick<DeltaTarget, 'home' | 'kind'>,
): { kind: CognitionObjectKind; bundleKind?: BundleKind } | null {
  const resolved = resolveHome(target.home);
  if (resolved === 'retired') return null;
  const entry = findHomeEntry(homes, resolved ?? target.home);
  if (!entry) return null;
  if (entry.stores?.length) {
    const shape = target.kind
      ? entry.stores.find((item) => item.kind === target.kind)
      : entry.stores[0];
    return shape ? { ...shape } : null;
  }
  return entry.store ? { ...entry.store } : null;
}

export function validateHomeRegistry(homes: readonly HomeRegistryEntry[]): { ok: true } | { ok: false; reason: string } {
  const seen = new Set<string>();
  for (const entry of homes) {
    const id = String(entry.home ?? '').trim();
    if (!id || !/^[a-z][a-z0-9_]{1,40}$/.test(id)) return { ok: false, reason: `家 id 非法：${id || '(空)'}` };
    if (seen.has(id)) return { ok: false, reason: `家 id 重复：${id}` };
    seen.add(id);
    const shapes = entry.stores ?? (entry.store ? [entry.store] : []);
    for (const shape of shapes) {
      const kind = shape.kind;
      if (kind !== 'assertion' && kind !== 'rule' && kind !== 'bundle') {
        return { ok: false, reason: `家 ${id} 的存储映射非法：${String(kind)}` };
      }
      if (kind === 'bundle' && shape.bundleKind !== 'template' && shape.bundleKind !== 'method') {
        return { ok: false, reason: `家 ${id} 的 bundle 映射缺 template/method` };
      }
    }
    if (!String(entry.label ?? '').trim()) return { ok: false, reason: `家 ${id} 缺 label` };
  }
  for (const builtin of BUILTIN_HOME_IDS) {
    if (!seen.has(builtin)) return { ok: false, reason: `内置家不可删除：${builtin}` };
  }
  return { ok: true };
}

const HOME_ID_PATTERN = /^[a-z][a-z0-9_]{1,40}$/;

function normalizeStoreShapes(raw: unknown): HomeRegistryEntry['stores'] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const shapes = raw
    .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object' && !Array.isArray(item))
    .map((item) => ({
      kind: item.kind as CognitionObjectKind,
      ...(item.bundleKind ? { bundleKind: item.bundleKind as BundleKind } : {}),
    }));
  return shapes.length ? shapes : undefined;
}

/** 防御性归一：旧 7 家经别名归一到两家；退役家丢弃但自定义未知家原样保留。 */
export function normalizeHomeRegistry(raw: unknown): HomeRegistryEntry[] {
  const merged = new Map<string, HomeRegistryEntry>();
  for (const entry of DEFAULT_HOME_REGISTRY) {
    merged.set(entry.home, { ...entry, examples: [...entry.examples], ...(entry.stores ? { stores: entry.stores.map((shape) => ({ ...shape })) } : {}) });
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const r = item as Record<string, unknown>;
      const rawHome = typeof r.home === 'string' ? r.home.trim() : '';
      if (!rawHome) continue;
      const resolved = resolveHome(rawHome);
      if (resolved === 'retired' || resolved === undefined) {
        // 未知自定义家原样保留；退役家不再进入判定注册表。
        if (resolved === undefined && HOME_ID_PATTERN.test(rawHome)) {
          merged.set(rawHome, {
            home: rawHome,
            label: typeof r.label === 'string' && r.label.trim() ? r.label : rawHome,
            definition: typeof r.definition === 'string' ? r.definition : '',
            examples: Array.isArray(r.examples) ? r.examples.filter((e): e is string => typeof e === 'string') : [],
            pool: (typeof r.pool === 'string' && (r.pool === 'ontology' || r.pool === 'recall') ? r.pool : 'recall') as CandidatePool,
            ...(normalizeStoreShapes(r.stores) ? { stores: normalizeStoreShapes(r.stores) } : {}),
            ...(r.store && typeof r.store === 'object' && !Array.isArray(r.store)
              ? {
                  store: {
                    kind: (r.store as Record<string, unknown>).kind as CognitionObjectKind,
                    ...((r.store as Record<string, unknown>).bundleKind
                      ? { bundleKind: (r.store as Record<string, unknown>).bundleKind as BundleKind }
                      : {}),
                  },
                }
              : {}),
            ...(r.builtin === true ? { builtin: true as const } : {}),
          });
        }
        continue;
      }
      const builtin = DEFAULT_HOME_REGISTRY.find((entry) => entry.home === resolved);
      merged.set(resolved, {
        home: resolved,
        label: typeof r.label === 'string' && r.label.trim() ? r.label : (builtin?.label ?? resolved),
        definition: typeof r.definition === 'string' ? r.definition : (builtin?.definition ?? ''),
        examples: Array.isArray(r.examples)
          ? r.examples.filter((e): e is string => typeof e === 'string')
          : [...(builtin?.examples ?? [])],
        // 内置家的落池与存储映射以出厂为准，不允许被旧数据漂移。
        pool: builtin?.pool ?? (typeof r.pool === 'string' && (r.pool === 'ontology' || r.pool === 'recall') ? r.pool : 'recall'),
        ...(builtin?.store ? { store: { ...builtin.store } } : {}),
        ...(builtin?.stores ? { stores: builtin.stores.map((shape) => ({ ...shape })) } : {}),
        ...(builtin ? { builtin: true as const } : {}),
      });
    }
  }
  return [...merged.values()];
}

export interface CognitionObject {
  id: string;
  kind: CognitionObjectKind;
  home: ContentHome;
  /** assertion：字段人类名；rule/bundle：标题。 */
  title: string;
  /** assertion：值文本；rule：判断语句；bundle：正文（结构/步骤）。 */
  statement: string;
  origin: string;
  status: CognitionObjectStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** assertion 槽位（本体分组+字段）。 */
  groupId?: string;
  fieldName?: string;
  /** 信息截至年月 YYYY-MM。 */
  asOf?: string;
  verified?: boolean | 'independent';
  ruleKind?: 'operation' | 'preference' | 'constraint';
  applicableWhen?: string[];
  forbiddenWhen?: string[];
  bundleKind?: BundleKind;
  sensitivity?: 'normal' | 'sensitive';
  restricted?: boolean;
  project?: string;
  source?: string;
  scope?: string;
  evidenceRefs?: DeltaEvidenceRef[];
  /** 软删时间（remove 不物理清，purge 才清）。 */
  deletedAt?: string;
  /** 并入去向（merge 语义保留在版本链之外的事实指针）。 */
  mergedIntoId?: string;
  /** 来源管理对象只由兼容桥更新，禁止 Delta 与旧业务同时写。 */
  managedSource?: string;
  /** 管理面的稳定类型（旧六类）；与 kind 正交，供呈现层与运行时读取。 */
  assetType?: 'cognition' | 'personal' | 'rule' | 'template' | 'skill_method' | 'fact';
  contentCategory?: string;
  /** 具体未来用途；评审上下文，不是授权范围。 */
  value?: string;
  scopePolicy?: Record<string, unknown>;
  spaceId?: string;
  maturity?: 'seed' | 'bud' | 'transfer_validated' | 'effectiveness_validated';
  lifecycleStatus?: 'user_confirmed_unverified' | 'automatically_extracted_unverified' | 'system_precipitated_unverified';
  candidateId?: string;
  reviewDecisionId?: string;
  /** 长期回答偏好的本人授权指纹；缺失 = 未授权自动带入。 */
  standingPreferenceAuthority?: Record<string, unknown>;
  recommendedAction?: 'pause' | 'rework';
  recommendationReason?: string;
  /** 在用版本指针；缺省=跟随最新 version。 */
  activeVersion?: string;
  purgedAt?: string;
  tags?: string[];
  familyName?: string;
  relations?: Array<Record<string, unknown>>;
  ontologyRefs?: Array<Record<string, unknown>>;
  /** 管理面罕见字段兜底；与对象同一条记录，不是第二份正文。 */
  assetMeta?: Record<string, unknown>;
}

/** 兼容契约：保留完整来源形状。业务 API 不变，存储权威可逐用户切换。
 * JSONL 版本/采用/审计流继续作为不可变支撑账，不在对象主档复制正文历史。 */
export interface CognitionCompatibilityState {
  mode: 'mirror' | 'unified';
  revision: number;
  records: Record<string, Record<string, Record<string, unknown>>>;
  po?: Record<string, unknown>;
  ontologyCandidates?: Record<string, unknown>[];
  pendingProjection: boolean;
  /** Absent with pending=true means full recovery (legacy markers remain compatible). */
  projectionChanges?: { records: Record<string, string[]>; po?: boolean; ontologyCandidates?: boolean };
  /** 两家迁移完成标记：ability-assets 转只读，SKILL 类资产不再投影为对象。 */
  twoHomes?: { version: 1; at: string; templateAssetId?: string; migratedAssetIds: string[] };
  /** 旧资产读口退休标记：存在时 ability-assets 读/写只走 doc.objects，兼容记录不再使用。 */
  assetRetirement?: {
    version: 1;
    at: string;
    backupDir?: string;
    retiredIds: string[];
    templateSkillId?: string;
  };
  /** 旧资产壳退役后的身份/管理元数据；正文、条件不再存这里。 */
  assetAliases?: Record<string, Record<string, unknown>>;
  /** 旧资产壳退役标记：objects 已删除，读取按别名解析到本体记录。 */
  assetShellRetirement?: {
    version: 1;
    at: string;
    backupDir?: string;
    retiredObjectIds: string[];
    aliasIds: string[];
  };
  migratedAt: string;
}

export interface CognitionStoreDocument {
  schemaVersion: 1;
  /** 本体领域共用认知主档（只读兼容历史 JSON 载荷，供 ONTOLOGY.md 迁移器与旧别名读取）。 */
  ontology?: OpaqueOntologyDocument;
  compatibility?: CognitionCompatibilityState;
  objects: Record<string, CognitionObject>;
  /** 家注册表（数据化：内置两家出厂种子、不可删；旧 7 家归一后读入）。 */
  homes: HomeRegistryEntry[];
  /** 已落地 Delta 的精确重放索引：deltaId → true（有界 FIFO；防同一 Delta 双提交/崩溃重试双落地）。 */
  appliedDeltas: Record<string, true>;
  appliedOrder: string[];
  /** Durable replay fingerprints survive eviction of the fast index. */
  deltaReceipts?: Record<string, string>;
  pendingJournal?: { key: string; objectId?: string; line: Record<string, unknown> }[];
  updatedAt: string;
}

export const COGNITION_STORE_SCHEMA_VERSION = 1 as const;
export const APPLIED_DELTA_INDEX_MAX = 500;

/** 家 → 本库物理形态（按默认注册表便捷查表；文档级判定走 storeShapeForHomes(doc.homes, …)）。 */
export function homeToObjectShape(
  home: ContentHome,
): { kind: CognitionObjectKind; bundleKind?: BundleKind } | null {
  return storeShapeForHomes(DEFAULT_HOME_REGISTRY, home);
}
export function emptyCognitionStore(): CognitionStoreDocument {
  return {
    schemaVersion: COGNITION_STORE_SCHEMA_VERSION,
    objects: {},
    homes: DEFAULT_HOME_REGISTRY.map((entry) => ({ ...entry, examples: [...entry.examples] })),
    appliedDeltas: {},
    appliedOrder: [],
    updatedAt: new Date().toISOString(),
  };
}

function str(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function optionalStr(value: unknown): string | undefined {
  const s = str(value).trim();
  return s ? s : undefined;
}

function optionalStrArray(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    const s = value.trim();
    return s ? [s] : undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const rows = value.filter((row): row is string => typeof row === 'string' && Boolean(row.trim())).map((row) => row.trim());
  return rows.length ? rows : undefined;
}

function optionalRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function optionalRecordArray(value: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(value)) return undefined;
  const rows = value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === 'object' && !Array.isArray(row));
  return rows.length ? rows : undefined;
}

/** 防御性归一：字段级容错（单字段坏不拖垮整档），形状不对的对象剔除。 */
export function normalizeCognitionObject(raw: unknown): CognitionObject | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const id = str(r.id).trim();
  const kind = str(r.kind);
  if (!id || (kind !== 'assertion' && kind !== 'rule' && kind !== 'bundle')) return null;
  const status = str(r.status, 'active');
  const rawHome = str(r.home);
  const resolvedHome = resolveHome(rawHome);
  return {
    id,
    kind,
    home: (resolvedHome === 'ontology' || resolvedHome === 'skill' ? resolvedHome : rawHome) as ContentHome,
    title: str(r.title),
    statement: str(r.statement),
    origin: str(r.origin, 'import'),
    status: status === 'paused' || status === 'archived' || status === 'deleted' ? status : 'active',
    version: Number.isFinite(r.version) && (r.version as number) > 0 ? Math.floor(r.version as number) : 1,
    createdAt: str(r.createdAt, new Date().toISOString()),
    updatedAt: str(r.updatedAt, new Date().toISOString()),
    ...(optionalStr(r.groupId) ? { groupId: optionalStr(r.groupId) } : {}),
    ...(optionalStr(r.fieldName) ? { fieldName: optionalStr(r.fieldName) } : {}),
    ...(optionalStr(r.asOf) ? { asOf: optionalStr(r.asOf) } : {}),
    ...(r.verified === true || r.verified === 'independent' ? { verified: r.verified } : {}),
    ...(optionalStr(r.ruleKind) && ['operation', 'preference', 'constraint'].includes(str(r.ruleKind))
      ? { ruleKind: str(r.ruleKind) as CognitionObject['ruleKind'] }
      : {}),
    ...(optionalStrArray(r.applicableWhen) ? { applicableWhen: optionalStrArray(r.applicableWhen) } : {}),
    ...(optionalStrArray(r.forbiddenWhen) ? { forbiddenWhen: optionalStrArray(r.forbiddenWhen) } : {}),
    ...(optionalStr(r.bundleKind) && ['template', 'method'].includes(str(r.bundleKind))
      ? { bundleKind: str(r.bundleKind) as BundleKind }
      : {}),
    ...(r.sensitivity === 'sensitive' ? { sensitivity: 'sensitive' } : {}),
    ...(r.restricted === true ? { restricted: true } : {}),
    ...(optionalStr(r.project) ? { project: optionalStr(r.project) } : {}),
    ...(optionalStr(r.source) ? { source: optionalStr(r.source) } : {}),
    ...(optionalStr(r.scope) ? { scope: optionalStr(r.scope) } : {}),
    ...(Array.isArray(r.evidenceRefs) ? { evidenceRefs: r.evidenceRefs as DeltaEvidenceRef[] } : {}),
    ...(optionalStr(r.managedSource) ? { managedSource: optionalStr(r.managedSource) } : {}),
    ...(optionalStr(r.deletedAt) ? { deletedAt: optionalStr(r.deletedAt) } : {}),
    ...(optionalStr(r.mergedIntoId) ? { mergedIntoId: optionalStr(r.mergedIntoId) } : {}),
    ...(optionalStr(r.assetType) && ['cognition', 'personal', 'rule', 'template', 'skill_method', 'fact'].includes(str(r.assetType))
      ? { assetType: str(r.assetType) as CognitionObject['assetType'] } : {}),
    ...(optionalStr(r.contentCategory) ? { contentCategory: optionalStr(r.contentCategory) } : {}),
    ...(optionalStr(r.value) ? { value: optionalStr(r.value) } : {}),
    ...(optionalRecord(r.scopePolicy) ? { scopePolicy: optionalRecord(r.scopePolicy) } : {}),
    ...(optionalStr(r.spaceId) ? { spaceId: optionalStr(r.spaceId) } : {}),
    ...(optionalStr(r.maturity) && ['seed', 'bud', 'transfer_validated', 'effectiveness_validated'].includes(str(r.maturity))
      ? { maturity: str(r.maturity) as CognitionObject['maturity'] } : {}),
    ...(optionalStr(r.lifecycleStatus) && ['user_confirmed_unverified', 'automatically_extracted_unverified', 'system_precipitated_unverified'].includes(str(r.lifecycleStatus))
      ? { lifecycleStatus: str(r.lifecycleStatus) as CognitionObject['lifecycleStatus'] } : {}),
    ...(optionalStr(r.candidateId) ? { candidateId: optionalStr(r.candidateId) } : {}),
    ...(optionalStr(r.reviewDecisionId) ? { reviewDecisionId: optionalStr(r.reviewDecisionId) } : {}),
    ...(optionalRecord(r.standingPreferenceAuthority) ? { standingPreferenceAuthority: optionalRecord(r.standingPreferenceAuthority) } : {}),
    ...(optionalStr(r.recommendedAction) === 'pause' || optionalStr(r.recommendedAction) === 'rework'
      ? { recommendedAction: optionalStr(r.recommendedAction) as CognitionObject['recommendedAction'] } : {}),
    ...(optionalStr(r.recommendationReason) ? { recommendationReason: optionalStr(r.recommendationReason) } : {}),
    ...(optionalStr(r.activeVersion) ? { activeVersion: optionalStr(r.activeVersion) } : {}),
    ...(optionalStr(r.purgedAt) ? { purgedAt: optionalStr(r.purgedAt) } : {}),
    ...(optionalStrArray(r.tags) ? { tags: optionalStrArray(r.tags) } : {}),
    ...(optionalStr(r.familyName) ? { familyName: optionalStr(r.familyName) } : {}),
    ...(optionalRecordArray(r.relations) ? { relations: optionalRecordArray(r.relations) } : {}),
    ...(optionalRecordArray(r.ontologyRefs) ? { ontologyRefs: optionalRecordArray(r.ontologyRefs) } : {}),
    ...(optionalRecord(r.assetMeta) ? { assetMeta: optionalRecord(r.assetMeta) } : {}),
  };
}

export function normalizeCognitionStoreDocument(raw: unknown): CognitionStoreDocument {
  const doc = emptyCognitionStore();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return doc;
  const r = raw as Record<string, unknown>;
  if (r.ontology !== undefined) {
    if (!r.ontology || typeof r.ontology !== 'object' || Array.isArray(r.ontology)) {
      throw new Error('invalid ontology document');
    }
    const rawOntology = r.ontology as Record<string, unknown>;
    const rawRecords = rawOntology.records && typeof rawOntology.records === 'object' && !Array.isArray(rawOntology.records)
      ? { ...(rawOntology.records as Record<string, unknown>) }
      : {};
    doc.ontology = {
      ...rawOntology,
      records: rawRecords,
    };
  }
  const objects: Record<string, CognitionObject> = {};
  if (r.objects && typeof r.objects === 'object' && !Array.isArray(r.objects)) {
    for (const [id, value] of Object.entries(r.objects as Record<string, unknown>)) {
      const normalized = normalizeCognitionObject(value);
      if (normalized && normalized.id === id) Object.defineProperty(objects, id, { value: normalized, writable: true, enumerable: true, configurable: true });
    }
  }
  if (r.appliedDeltas && typeof r.appliedDeltas === 'object' && !Array.isArray(r.appliedDeltas)) {
    for (const deltaId of Object.keys(r.appliedDeltas as Record<string, unknown>)) {
      if (deltaId) {
        doc.appliedDeltas[deltaId] = true;
        doc.appliedOrder.push(deltaId);
      }
    }
  }
  if (r.deltaReceipts !== undefined) {
    if (!r.deltaReceipts || typeof r.deltaReceipts !== 'object' || Array.isArray(r.deltaReceipts)
      || Object.values(r.deltaReceipts).some(v => typeof v !== 'string' || !/^[a-f0-9]{64}$/.test(v))) throw new Error('invalid delta receipts');
    doc.deltaReceipts = { ...r.deltaReceipts as Record<string, string> };
  }
  if (r.pendingJournal !== undefined) {
    if (!Array.isArray(r.pendingJournal) || r.pendingJournal.some(v => !v || typeof v.key !== 'string'
      || (v.objectId !== undefined && !/^[A-Za-z0-9_-]+$/.test(v.objectId)) || !v.line || typeof v.line !== 'object' || Array.isArray(v.line))) throw new Error('invalid pending journal');
    doc.pendingJournal = r.pendingJournal;
  }
  if (r.compatibility !== undefined) {
    const c = r.compatibility as CognitionCompatibilityState;
    if (!c || (c.mode !== 'mirror' && c.mode !== 'unified') || !Number.isSafeInteger(c.revision)
      || c.revision < 1 || !c.records || typeof c.records !== 'object' || Array.isArray(c.records)
      || (!c.records['ability-assets'] && !c.assetRetirement) || !c.records.candidates
      || !c.po || !Array.isArray(c.po.groups) || !Array.isArray(c.po.trash)
      || (c.ontologyCandidates !== undefined && !Array.isArray(c.ontologyCandidates))
      || typeof c.pendingProjection !== 'boolean' || typeof c.migratedAt !== 'string'
      || (c.assetRetirement !== undefined && (
        c.assetRetirement.version !== 1
        || typeof c.assetRetirement.at !== 'string'
        || !Array.isArray(c.assetRetirement.retiredIds)
        || c.assetRetirement.retiredIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id))
        || (c.assetRetirement.backupDir !== undefined && typeof c.assetRetirement.backupDir !== 'string')
        || (c.assetRetirement.templateSkillId !== undefined && typeof c.assetRetirement.templateSkillId !== 'string')
      ))
      || (c.assetAliases !== undefined && (!c.assetAliases || typeof c.assetAliases !== 'object' || Array.isArray(c.assetAliases)
        || Object.entries(c.assetAliases).some(([id, alias]) => !/^[A-Za-z0-9_-]+$/.test(id)
          || !alias || typeof alias !== 'object' || Array.isArray(alias)
          || typeof (alias as Record<string, unknown>).recordId !== 'string'
          || !(alias as Record<string, unknown>).recordId)))
      || (c.assetShellRetirement !== undefined && (
        c.assetShellRetirement.version !== 1
        || typeof c.assetShellRetirement.at !== 'string'
        || !Array.isArray(c.assetShellRetirement.retiredObjectIds)
        || c.assetShellRetirement.retiredObjectIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id))
        || !Array.isArray(c.assetShellRetirement.aliasIds)
        || c.assetShellRetirement.aliasIds.some((id) => typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id))
        || (c.assetShellRetirement.backupDir !== undefined && typeof c.assetShellRetirement.backupDir !== 'string')
      ))) {
      throw new Error('invalid cognition compatibility state');
    }
    if (c.projectionChanges) {
      const dirty = c.projectionChanges;
      if (!dirty.records || typeof dirty.records !== 'object' || Array.isArray(dirty.records)
        || Object.entries(dirty.records).some(([key, ids]) => !['ability-assets', 'candidates'].includes(key)
          || !Array.isArray(ids) || ids.some(id => typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id)))
        || (dirty.po !== undefined && typeof dirty.po !== 'boolean')
        || (dirty.ontologyCandidates !== undefined && typeof dirty.ontologyCandidates !== 'boolean')) throw new Error('invalid cognition projection changes');
    }
    doc.compatibility = JSON.parse(JSON.stringify(c)) as CognitionCompatibilityState;
  }
  doc.updatedAt = str(r.updatedAt, doc.updatedAt);
  return { ...doc, objects, homes: normalizeHomeRegistry(r.homes) };
}

/** assertion 槽位寻址：同 (groupId, fieldName) 只有一条活对象。 */
export function findAssertionSlot(
  doc: CognitionStoreDocument,
  groupId: string | undefined,
  fieldName: string,
): CognitionObject | undefined {
  const gid = groupId ?? '';
  return Object.values(doc.objects).find(
    (o) =>
      o.kind === 'assertion' &&
      o.status !== 'deleted' &&
      (o.groupId ?? '') === gid &&
      o.fieldName === fieldName,
  );
}

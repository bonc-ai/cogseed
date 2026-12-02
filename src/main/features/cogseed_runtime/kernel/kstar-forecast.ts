/**
 * KSTAR 预测封套：模型通过专用工具提交结构化预测，host 校验后再落行动前快照。
 * 不 eval 字符串、不复用任意工具参数、不把预测正文写进用户可见事件。
 */
import { z } from 'zod';

export const KSTAR_FORECAST_TOOL = 'kstar_forecast';

export interface KstarForecastAction {
  sequence: number;
  action: string;
  expectedTools: string[];
  expectedActors: string[];
  expectedResult: string;
  acceptanceSignals: string[];
}

export interface KstarForecastKnowledgeRef {
  kind: 'ontology' | 'skill';
  id: string;
  version?: string;
}

export type KstarKnowledgeBasis = 'read' | 'checked_empty' | 'not_applicable';

export interface KstarForecastKnowledge {
  /** read=真读过 refs；checked_empty=查过且为空；not_applicable=判为不需要持久知识。 */
  basis: KstarKnowledgeBasis;
  /** basis=read 时至少一条；其余两种必须为空。 */
  refs: KstarForecastKnowledgeRef[];
  /** checked_empty：实际查询词。 */
  query?: string;
  /** checked_empty：查询返回条数，必须为 0。 */
  returned?: number;
  note?: string;
}

/** 旧快照里的两态声明；只读兼容，不再由模型提交。 */
export interface LegacyKstarForecastKnowledge {
  refs: KstarForecastKnowledgeRef[];
  none: boolean;
  note?: string;
}

export interface KstarForecastEnvelope {
  schemaVersion: 1;
  actions: KstarForecastAction[];
  /** 知识检查结果：读过的引用 / 查过为空 / 判为不需要。 */
  knowledge: KstarForecastKnowledge;
}

export type KstarForecastParseResult =
  | { ok: true; envelope: KstarForecastEnvelope }
  | { ok: false; reason: string };

const actionSchema = z.object({
  sequence: z.number().int().min(0).max(100).optional(),
  action: z.string().trim().min(1).max(500),
  expectedTools: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
  expectedActors: z.array(z.string().trim().min(1).max(100)).max(10).optional(),
  expectedResult: z.string().trim().min(1).max(2_000),
  acceptanceSignals: z.array(z.string().trim().min(1).max(300)).max(10).optional(),
}).strict();

const knowledgeRefSchema = z.object({
  kind: z.enum(['ontology', 'skill']),
  id: z.string().trim().min(1).max(160),
  version: z.string().trim().min(1).max(80).optional(),
}).strict();

const knowledgeSchema = z.object({
  basis: z.enum(['read', 'checked_empty', 'not_applicable']),
  refs: z.array(knowledgeRefSchema).max(20).optional(),
  query: z.string().trim().min(1).max(200).optional(),
  returned: z.number().int().min(0).max(100_000).optional(),
  note: z.string().trim().min(1).max(300).optional(),
}).strict().superRefine((value, ctx) => {
  const refs = value.refs ?? [];
  if (value.basis === 'read') {
    if (!refs.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['refs'], message: 'basis=read requires at least one knowledge reference' });
    if (value.query !== undefined || value.returned !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['basis'], message: 'query/returned are only valid for checked_empty' });
    }
  } else if (refs.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['refs'], message: `basis=${value.basis} requires an empty refs list` });
  }
  if (value.basis === 'checked_empty') {
    if (!value.query) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['query'], message: 'checked_empty requires the query you ran' });
    if (value.returned !== 0) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['returned'], message: 'checked_empty requires returned=0' });
  } else if (value.query !== undefined || value.returned !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['basis'], message: 'query/returned are only valid for checked_empty' });
  }
  const seen = new Set<string>();
  refs.forEach((ref, index) => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['refs', index], message: 'duplicate knowledge reference' });
    seen.add(key);
  });
});

const envelopeSchema = z.object({
  schemaVersion: z.literal(1).optional(),
  actions: z.array(actionSchema).min(1).max(8),
  knowledge: knowledgeSchema,
}).strict();

/** 读旧快照：两态 none 映射到三态；新形状原样返回。 */
export function normalizeStoredKstarKnowledge(
  value: KstarForecastKnowledge | LegacyKstarForecastKnowledge | undefined,
): KstarForecastKnowledge | undefined {
  if (!value) return undefined;
  if ('basis' in value) return value;
  return {
    basis: value.none ? 'not_applicable' : 'read',
    refs: value.refs,
    ...(value.note ? { note: value.note } : {}),
  };
}

export function parseKstarForecastEnvelope(input: unknown): KstarForecastParseResult {
  const parsed = envelopeSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path?.length ? issue.path.join('.') : 'envelope';
    return { ok: false, reason: `${path}: ${issue?.message ?? 'invalid forecast'}`.slice(0, 400) };
  }
  return {
    ok: true,
    envelope: {
      schemaVersion: 1,
      actions: parsed.data.actions.map((action, index) => ({
        sequence: action.sequence ?? index,
        action: action.action,
        expectedTools: action.expectedTools ?? [],
        expectedActors: action.expectedActors ?? [],
        expectedResult: action.expectedResult,
        acceptanceSignals: action.acceptanceSignals ?? [],
      })),
      knowledge: {
        basis: parsed.data.knowledge.basis,
        refs: (parsed.data.knowledge.refs ?? []).map((ref) => ({
          kind: ref.kind,
          id: ref.id,
          ...(ref.version ? { version: ref.version } : {}),
        })),
        ...(parsed.data.knowledge.query ? { query: parsed.data.knowledge.query } : {}),
        ...(parsed.data.knowledge.returned !== undefined ? { returned: parsed.data.knowledge.returned } : {}),
        ...(parsed.data.knowledge.note ? { note: parsed.data.knowledge.note } : {}),
      },
    },
  };
}

/** JSON Schema for the runtime tool catalog（与 zod 校验同源字段）。 */
export const KSTAR_FORECAST_PARAMETERS = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'integer', enum: [1] },
    actions: {
      type: 'array',
      minItems: 1,
      maxItems: 8,
      items: {
        type: 'object',
        properties: {
          sequence: { type: 'integer', minimum: 0, maximum: 100 },
          action: { type: 'string' },
          expectedTools: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          expectedActors: { type: 'array', items: { type: 'string' }, maxItems: 10 },
          expectedResult: { type: 'string' },
          acceptanceSignals: { type: 'array', items: { type: 'string' }, maxItems: 10 },
        },
        required: ['action', 'expectedResult'],
        additionalProperties: false,
      },
    },
    knowledge: {
      type: 'object',
      properties: {
        basis: { type: 'string', enum: ['read', 'checked_empty', 'not_applicable'] },
        refs: {
          type: 'array',
          maxItems: 20,
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['ontology', 'skill'] },
              id: { type: 'string', maxLength: 160 },
              version: { type: 'string', maxLength: 80 },
            },
            required: ['kind', 'id'],
            additionalProperties: false,
          },
        },
        query: { type: 'string', maxLength: 200 },
        returned: { type: 'integer', minimum: 0, maximum: 100000 },
        note: { type: 'string', maxLength: 300 },
      },
      required: ['basis'],
      additionalProperties: false,
    },
  },
  required: ['actions', 'knowledge'],
  additionalProperties: false,
} as const;

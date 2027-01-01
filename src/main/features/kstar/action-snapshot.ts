/**
 * KSTAR 行动前快照：append-only JSONL，按 runtime session 记录预期；
 * 实际动作复用现有 session-store 工具记录，不每步覆写 episode。
 * 只存预测/引用，不存用户可见正文。
 */
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { createHash } from 'node:crypto';

import { userCloudRoot } from '../../paths';
import { appendJsonlAtomic, safeId } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { loadCognitionStoreSync } from '../cognition_kernel/store';
import type { RuntimeKernelRequest } from '../cogseed_runtime/kernel/types';
import {
  normalizeStoredKstarKnowledge,
  type KstarForecastEnvelope,
  type KstarForecastKnowledge,
  type LegacyKstarForecastKnowledge,
} from '../cogseed_runtime/kernel/kstar-forecast';

export interface ActionSnapshotForecastView {
  aHat: { plan: string[]; expectedTools: string[]; expectedActors: string[] };
  rHat: { summary: string; acceptanceSignals: string[]; predictedFiles: string[] };
  predictedRisks: string[];
  knowledge?: KstarForecastKnowledge;
  knowledgeDeclarations?: Array<{
    snapshotId: string;
    seq: number;
    envelopeSequence?: number;
    instance: KstarActionSnapshot['instance'];
    knowledgePin: KstarActionSnapshot['knowledgePin'];
    frozenAt: string;
  }>;
  forecastCreatedAt?: string;
}

export interface KstarActionSnapshot {
  schemaVersion: 1;
  id: string;
  seq: number;
  /** 封套内声明的动作序号（多 action 计划保序）；历史快照可能缺失。 */
  envelopeSequence?: number;
  instance: { runtimeSessionId: string; requestId: string; traceId?: string };
  knowledgePin: {
    ontologyRevision?: number;
    /** 只记认知技能（cognition_owned）的版本；工具技能属于能力，不参与知识归因。 */
    skillVersionPins: Record<string, string>;
    /** 模型在预测里声明的知识检查结果；旧快照可能是 none 两态。 */
    declared?: KstarForecastKnowledge | LegacyKstarForecastKnowledge;
    /** 任务引用（运行时的 trace id，格式 cogseed-task-<id>）。
     *  本体查询回执与资产读回执都按 task id 落盘，这里留关联键，
     *  归因时顺着它查「这条预测是基于哪些被读过的知识」——
     *  不在快照里复制一份读集合，避免两处记录漂移。 */
    taskRef?: string;
    /** Host actor turn at forecast creation; absent on legacy/native rows. */
    turnId?: string;
  };
  aHat: { plan: string[]; expectedTools: string[]; expectedActors: string[] };
  rHat: { summary: string; acceptanceSignals: string[] };
  frozenAt: string;
}

export interface RuntimeObservationRef {
  schemaVersion: 1;
  at: string;
  runtimeSessionId: string;
  requestId: string;
  traceId?: string;
  forecastIds: string[];
  finalTextChars: number;
  observationRefs: string[];
}

function sessionFileStem(runtimeSessionId: string): string {
  if (safeId(runtimeSessionId)) return runtimeSessionId;
  return 'rs-' + createHash('sha256').update(runtimeSessionId).digest('hex').slice(0, 24);
}

export function actionSnapshotPath(userId: string, runtimeSessionId: string): string {
  return path.join(userCloudRoot(userId), 'kstar', 'action-snapshots', `${sessionFileStem(runtimeSessionId)}.jsonl`);
}

export function runtimeObservationPath(userId: string, runtimeSessionId: string): string {
  return path.join(userCloudRoot(userId), 'kstar', 'runtime-observations', `${sessionFileStem(runtimeSessionId)}.jsonl`);
}

export async function appendActionSnapshots(
  userId: string,
  request: {
    runtimeSessionId: string;
    requestId: string;
    traceId?: string;
    turnId?: string;
    /** 快照只持久化 id→版本；协议的 manifestHash 等字段不落这里。 */
    skillVersionPins?: Array<{ skillId: string; version: string }>;
  },
  envelope: KstarForecastEnvelope,
  options: { frozenAt?: string } = {},
): Promise<KstarActionSnapshot[]> {
  if (!safeId(userId)) throw new Error('invalid user');
  const file = actionSnapshotPath(userId, request.runtimeSessionId);
  // This writer is the snapshot append owner. Its file-edit lock covers the
  // entire read/allocate/envelope append; atomic append uses a distinct line
  // lock internally, so no non-reentrant lock is acquired twice.
  return fileEditLock(file).runExclusive(async () => {
    const existing = await listActionSnapshots(userId, request.runtimeSessionId);
    // Count alone can reuse a sequence from legacy collisions or sparse rows.
    const nextSeq = existing.reduce((next, row) => Number.isSafeInteger(row.seq)
      ? Math.max(next, row.seq + 1) : next, existing.length);
    if (!Number.isSafeInteger(nextSeq + envelope.actions.length)) throw new Error('snapshot sequence exhausted');
    const frozenAt = options.frozenAt ?? new Date().toISOString();
    const ontologyRevision = loadCognitionStoreSync(userId).ontology?.revision;
    const skillVersionPins = Object.fromEntries((request.skillVersionPins ?? []).map((pin) => [pin.skillId, pin.version]));
    const snapshots: KstarActionSnapshot[] = [];
    for (let index = 0; index < envelope.actions.length; index += 1) {
      const action = envelope.actions[index];
      const seq = nextSeq + index;
      const snapshot: KstarActionSnapshot = {
        schemaVersion: 1,
        id: `fc-${sessionFileStem(request.runtimeSessionId)}-${seq}`,
        seq,
        ...(typeof action.sequence === 'number' ? { envelopeSequence: action.sequence } : {}),
        instance: {
          runtimeSessionId: request.runtimeSessionId,
          requestId: request.requestId,
          ...(request.traceId ? { traceId: request.traceId } : {}),
        },
        knowledgePin: {
          ...(ontologyRevision !== undefined ? { ontologyRevision } : {}),
          skillVersionPins,
          ...(request.turnId ? { turnId: request.turnId } : {}),
          declared: envelope.knowledge,
          ...(request.traceId ? { taskRef: request.traceId } : {}),
        },
        aHat: {
          plan: [action.action],
          expectedTools: action.expectedTools,
          expectedActors: action.expectedActors,
        },
        rHat: {
          summary: action.expectedResult,
          acceptanceSignals: action.acceptanceSignals,
        },
        frozenAt,
      };
      await appendJsonlAtomic(file, snapshot);
      snapshots.push(snapshot);
    }
    return snapshots;
  });
}

export async function listActionSnapshots(userId: string, runtimeSessionId: string): Promise<KstarActionSnapshot[]> {
  if (!safeId(userId) || !runtimeSessionId) return [];
  let text: string;
  try { text = await fs.readFile(actionSnapshotPath(userId, runtimeSessionId), 'utf8'); } catch { return []; }
  const out: KstarActionSnapshot[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const row = JSON.parse(line) as KstarActionSnapshot;
      if (row?.schemaVersion === 1 && typeof row.id === 'string' && typeof row.seq === 'number') out.push(row);
    } catch { /* 坏行不拖垮聚合 */ }
  }
  return out.sort((a, b) => a.seq - b.seq);
}

/** 按任务引用找跨 session 的预测快照：群聊里模型回合 id 与收口任务
 *  run id 不同，只有预测里留下的 taskRef 能把两边接上。时间窗用于
 * 隔离同一任务的其他回合。 */
export async function listActionSnapshotsByTaskRef(
  userId: string,
  taskRef: string,
  since?: string,
  until?: string,
): Promise<KstarActionSnapshot[]> {
  if (!safeId(userId) || !taskRef) return [];
  let names: string[];
  try {
    names = await fs.readdir(path.join(userCloudRoot(userId), 'kstar', 'action-snapshots'));
  } catch {
    return [];
  }
  const sinceMs = since ? Date.parse(since) : Number.NaN;
  const untilMs = until ? Date.parse(until) : Number.NaN;
  const out: KstarActionSnapshot[] = [];
  for (const name of names.filter((entry) => entry.endsWith('.jsonl')).sort()) {
    const snapshots = await listActionSnapshots(userId, name.slice(0, -'.jsonl'.length));
    for (const snapshot of snapshots) {
      if (snapshot.knowledgePin.taskRef !== taskRef && snapshot.instance.traceId !== taskRef) continue;
      // episode 时间是本地时间，快照是 UTC ISO；按时间值比较，不能按字符串。
      const frozenMs = Date.parse(snapshot.frozenAt);
      if (Number.isFinite(sinceMs) && Number.isFinite(frozenMs) && frozenMs < sinceMs) continue;
      if (Number.isFinite(untilMs) && Number.isFinite(frozenMs) && frozenMs > untilMs) continue;
      out.push(snapshot);
    }
  }
  return out.sort((left, right) => left.frozenAt.localeCompare(right.frozenAt) || left.seq - right.seq);
}

/** 把行动前快照合并为世界模型复盘输入。
 *
 *  一个任务可以有多步行动，每步各自冻结预期。只取首条会让后续行动的
 *  预期写了却从不参与比对，ΔA 只能覆盖第一步；这里按 seq 顺序合并。 */
export function forecastFromSnapshots(snapshots: readonly KstarActionSnapshot[]): ActionSnapshotForecastView | undefined {
  const ordered = [...snapshots].sort((a, b) => a.seq - b.seq);
  const first = ordered[0];
  if (!first) return undefined;
  return {
    aHat: {
      plan: ordered.flatMap(snapshot => snapshot.aHat.plan),
      expectedTools: [...new Set(ordered.flatMap(snapshot => snapshot.aHat.expectedTools))],
      expectedActors: [...new Set(ordered.flatMap(snapshot => snapshot.aHat.expectedActors))],
    },
    rHat: {
      summary: ordered.map(snapshot => snapshot.rHat.summary).filter(Boolean).join(' / '),
      acceptanceSignals: [...new Set(ordered.flatMap(snapshot => snapshot.rHat.acceptanceSignals))],
      predictedFiles: [],
    },
    predictedRisks: [],
    ...(() => {
      const knowledge = normalizeStoredKstarKnowledge(first.knowledgePin.declared);
      return knowledge ? { knowledge } : {};
    })(),
    knowledgeDeclarations: ordered.map(snapshot => ({
      snapshotId: snapshot.id, seq: snapshot.seq,
      ...(snapshot.envelopeSequence !== undefined ? { envelopeSequence: snapshot.envelopeSequence } : {}),
      instance: snapshot.instance, knowledgePin: snapshot.knowledgePin, frozenAt: snapshot.frozenAt,
    })),
    forecastCreatedAt: first.frozenAt,
  };
}

/** 单条封装的兼容入口。 */
export function forecastFromSnapshot(snapshot: KstarActionSnapshot): ActionSnapshotForecastView {
  return forecastFromSnapshots([snapshot])!;
}

export async function appendRuntimeObservationRef(
  userId: string,
  input: {
    runtimeSessionId: string;
    requestId: string;
    traceId?: string;
    forecastIds: string[];
    finalTextChars: number;
    observationRefs: string[];
  },
): Promise<void> {
  if (!safeId(userId)) return;
  const record: RuntimeObservationRef = {
    schemaVersion: 1,
    at: new Date().toISOString(),
    runtimeSessionId: input.runtimeSessionId,
    requestId: input.requestId,
    ...(input.traceId ? { traceId: input.traceId } : {}),
    forecastIds: input.forecastIds.slice(0, 32),
    finalTextChars: Math.max(0, Math.floor(input.finalTextChars)),
    observationRefs: input.observationRefs.slice(0, 32),
  };
  await appendJsonlAtomic(runtimeObservationPath(userId, input.runtimeSessionId), record);
}

export async function listRuntimeObservationRefs(userId: string, runtimeSessionId: string): Promise<RuntimeObservationRef[]> {
  if (!safeId(userId) || !runtimeSessionId) return [];
  let text: string;
  try { text = await fs.readFile(runtimeObservationPath(userId, runtimeSessionId), 'utf8'); } catch { return []; }
  const out: RuntimeObservationRef[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line) as RuntimeObservationRef); } catch { /* ignore */ }
  }
  return out;
}

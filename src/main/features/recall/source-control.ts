import type { TaskScopeDeny } from './task-learning-boundary';
import { assertTaskDenyRegistrationCapability, type TaskDenyRegistrationCapability } from '../group_chat/task-learning-admission';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { cognitionMessageSourceId } from './source-identity';
import { withCognitionTransition } from '../cognition_bridge';
import * as fs from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import * as path from 'node:path';

import { safeId } from '../../storage';
import { listKnowledgeRecords } from '../cognition/knowledge-service';
import { recallJsonRecordPath } from './paths';
import {
  COGNITION_SOURCE_TYPES,
  cognitionSourceRefKey,
  cognitionSourceDependsOn,
  normalizeCognitionSourceRef,
  type CognitionSourceRef,
  type CognitionSourceType,
} from './source-service';
import { readRecallJsonRecord, updateRecallJsonRecord } from './store';
import type { RecallJsonRecord } from './types';

const SOURCE_CONTROL_COLLECTION = 'source-controls';

export type CognitionSourceAvailability = 'active' | 'paused' | 'removed';

export interface CognitionSourceControlRecord extends RecallJsonRecord {
  id: string;
  kind: CognitionSourceType;
  sourceId: string;
  subtype: CognitionSourceRef['subtype'];
  scope?: CognitionSourceRef['scope'];
  title?: string;
  sourceVersion?: string;
  locator?: CognitionSourceRef['locator'];
  task_scope_deny?: TaskScopeDeny;
  availability: CognitionSourceAvailability;
  lastErrorCode?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemoveCognitionSourceResult {
  control: CognitionSourceControlRecord;
  affectedAssetIds: string[];
  downgradedAssetIds: string[];
  pausedAssetIds?: string[];
  revokedAssetIds: string[];
  failedAssetIds: string[];
}

export interface CognitionSourceRemovalImpact {
  affectedAssetCount: number;
  revocableAssetCount: number;
}

function controlsDirectory(userId: string): string {
  return path.dirname(recallJsonRecordPath(userId, SOURCE_CONTROL_COLLECTION, 'placeholder'));
}

export function cognitionSourceControlId(source: Pick<CognitionSourceRef, 'kind' | 'id'>): string {
  const digest = createHash('sha256').update(cognitionSourceRefKey(source)).digest('hex').slice(0, 24);
  return `srcctl-${digest}`;
}

/** A read-boundary invalidation token, never an approval or availability grant. */
export function cognitionSourceControlSnapshot(userId: string, source: Pick<CognitionSourceRef, 'kind' | 'id'> & Partial<Pick<CognitionSourceRef, 'locator'>>): string {
  const parent = source.locator ? ':' + cognitionSourceControlSnapshot(userId, { kind: 'conversation', id: source.locator.conversationId })
    + ':' + cognitionSourceControlSnapshot(userId, { kind: 'conversation', id: cognitionMessageSourceId(source.locator.conversationId, source.locator.messageId) }) : '';
  const file = recallJsonRecordPath(userId, SOURCE_CONTROL_COLLECTION, cognitionSourceControlId(source));
  try { return createHash('sha256').update(readFileSync(file)).digest('hex') + parent; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing' + parent; throw error; }
}

function isSourceType(value: unknown): value is CognitionSourceType {
  return typeof value === 'string' && COGNITION_SOURCE_TYPES.includes(value as CognitionSourceType);
}

function isAvailability(value: unknown): value is CognitionSourceAvailability {
  return value === 'active' || value === 'paused' || value === 'removed';
}

function asSourceControl(value: RecallJsonRecord): CognitionSourceControlRecord {
  if (
    !isSourceType(value.kind)
    || typeof value.sourceId !== 'string'
    || !safeId(value.sourceId)
    || typeof value.subtype !== 'string'
    || !isAvailability(value.availability)
    || typeof value.createdAt !== 'string'
    || typeof value.updatedAt !== 'string'
    || (value.lastErrorCode !== undefined && (typeof value.lastErrorCode !== 'string' || !safeId(value.lastErrorCode)))
  ) throw new Error('malformed cognition source control');
  const source = normalizeCognitionSourceRef({
    kind: value.kind,
    id: value.sourceId,
    subtype: value.subtype,
    scope: value.scope,
    title: value.title,
    sourceVersion: value.sourceVersion,
    locator: value.locator,
  });
  if (!source || source.taxonomyVersion !== 2) throw new Error('malformed cognition source control source');
  if (cognitionSourceControlId(source) !== value.id) throw new Error('cognition source control identity mismatch');
  if (value.task_scope_deny !== undefined) {
    const d = value.task_scope_deny as TaskScopeDeny;
    if (!d || typeof d !== 'object' || d.version !== 1
      || Object.keys(d).some(k => !['version','conversationId','ownerRunId','submitRequestId','rootMessageId'].includes(k))
      || [d.conversationId,d.ownerRunId,d.submitRequestId,d.rootMessageId].some(id => typeof id !== 'string' || !safeId(id))
      || source.kind !== 'conversation' || source.subtype !== 'message'
      || source.id !== cognitionMessageSourceId(d.conversationId,d.rootMessageId)
      || source.locator?.conversationId !== d.conversationId || source.locator.messageId !== d.rootMessageId
      || source.locator.attachmentName || source.locator.range) throw new Error('task_scope_source_unverifiable');
  }
  return {
    ...value,
    kind: source.kind as CognitionSourceType,
    sourceId: source.id,
    subtype: source.subtype,
    ...(source.scope ? { scope: source.scope } : {}),
    ...(source.locator ? { locator: source.locator } : {}),
    ...(source.title ? { title: source.title } : {}),
    ...(source.sourceVersion ? { sourceVersion: source.sourceVersion } : {}),
  } as CognitionSourceControlRecord;
}

function requireCatalogSource(source: CognitionSourceRef): CognitionSourceRef & { kind: CognitionSourceType } {
  const normalized = normalizeCognitionSourceRef(source);
  if (!normalized || normalized.taxonomyVersion !== 2 || !isSourceType(normalized.kind)) {
    throw new Error('invalid cognition source');
  }
  return normalized as CognitionSourceRef & { kind: CognitionSourceType };
}

export async function listCognitionSourceControls(userId: string): Promise<CognitionSourceControlRecord[]> {
  let names: string[];
  try {
    names = await fs.readdir(controlsDirectory(userId));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const records = await Promise.all(names
    .filter((name) => name.endsWith('.json') && safeId(name.slice(0, -5)))
    .map((name) => readRecallJsonRecord(userId, SOURCE_CONTROL_COLLECTION, name.slice(0, -5))));
  return records
    .filter((record): record is RecallJsonRecord => Boolean(record))
    .map(asSourceControl)
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
}

export async function readCognitionSourceControl(
  userId: string,
  source: Pick<CognitionSourceRef, 'kind' | 'id'>,
): Promise<CognitionSourceControlRecord | undefined> {
  if (!isSourceType(source.kind) || typeof source.id !== 'string' || !safeId(source.id)) {
    throw new Error('invalid cognition source');
  }
  const record = await readRecallJsonRecord(userId, SOURCE_CONTROL_COLLECTION, cognitionSourceControlId(source));
  return record ? asSourceControl(record) : undefined;
}

async function setSourceControl(
  userId: string,
  sourceInput: CognitionSourceRef,
  availability: CognitionSourceAvailability,
  lastErrorCode?: string,
): Promise<CognitionSourceControlRecord> {
  const source = requireCatalogSource(sourceInput);
  if (lastErrorCode !== undefined && !safeId(lastErrorCode)) throw new Error('invalid cognition source error code');
  const id = cognitionSourceControlId(source);
  const now = new Date().toISOString();
  const updated = await withCognitionTransition(userId, () => updateRecallJsonRecord(userId, SOURCE_CONTROL_COLLECTION, id, (current) => {
    const previous = current ? asSourceControl(current) : undefined;
    if (previous?.task_scope_deny && (source.kind !== previous.kind || source.id !== previous.sourceId
      || source.subtype !== previous.subtype || source.locator && !isDeepStrictEqual(source.locator,previous.locator)))
      throw new Error('task_scope_source_unverifiable');
    return asSourceControl({
      schemaVersion: 1,
      ownerId: userId,
      id,
      kind: source.kind,
      sourceId: source.id,
      subtype: source.subtype,
      ...(source.scope ? { scope: source.scope } : {}),
      ...(source.title ? { title: source.title } : previous?.title ? { title: previous.title } : {}),
      ...(source.sourceVersion ? { sourceVersion: source.sourceVersion } : previous?.sourceVersion ? { sourceVersion: previous.sourceVersion } : {}),
      ...(source.locator ? { locator: source.locator } : previous?.locator ? { locator: previous.locator } : {}),
      ...(previous?.task_scope_deny ? {task_scope_deny:previous.task_scope_deny} : {}),
      availability,
      ...(lastErrorCode ? { lastErrorCode } : {}),
      createdAt: previous?.createdAt || now,
      updatedAt: now,
    } satisfies CognitionSourceControlRecord);
  }));
  return asSourceControl(updated);
}

/** Only a live real preparing-claim callback may create this immutable fact. */
export async function registerTaskScopeDeny(userId:string,rootSource:CognitionSourceRef,capability:TaskDenyRegistrationCapability):Promise<CognitionSourceControlRecord>{
  const source=requireCatalogSource(rootSource);
  return withCognitionTransition(userId,async()=>{
    const deny=await assertTaskDenyRegistrationCapability(userId,source,capability);
    const id=cognitionSourceControlId(source),now=new Date().toISOString();
    const record=await updateRecallJsonRecord(userId,SOURCE_CONTROL_COLLECTION,id,async current=>{
      await assertTaskDenyRegistrationCapability(userId,source,capability);
      const previous=current?asSourceControl(current):undefined;
      if(previous?.task_scope_deny){if(!isDeepStrictEqual(previous.task_scope_deny,deny))throw new Error('task_scope_source_unverifiable');return previous;}
      return asSourceControl({...previous,schemaVersion:1,ownerId:userId,id,kind:source.kind,sourceId:source.id,subtype:source.subtype,
        ...(source.scope?{scope:source.scope}:{}),locator:source.locator,availability:previous?.availability||'active',
        task_scope_deny:deny,createdAt:previous?.createdAt||now,updatedAt:now});
    });return asSourceControl(record);
  });
}

export function pauseCognitionSource(userId: string, source: CognitionSourceRef): Promise<CognitionSourceControlRecord> {
  return setSourceControl(userId, source, 'paused');
}

export function resumeCognitionSource(userId: string, source: CognitionSourceRef): Promise<CognitionSourceControlRecord> {
  return setSourceControl(userId, source, 'active');
}

export function reconnectCognitionSource(userId: string, source: CognitionSourceRef): Promise<CognitionSourceControlRecord> {
  return setSourceControl(userId, source, 'active');
}

export function markCognitionSourceFailure(
  userId: string,
  source: CognitionSourceRef,
  errorCode: string,
): Promise<CognitionSourceControlRecord> {
  return setSourceControl(userId, source, 'active', errorCode);
}

export function clearCognitionSourceFailure(userId: string, source: CognitionSourceRef): Promise<CognitionSourceControlRecord> {
  return setSourceControl(userId, source, 'active');
}

export async function isCognitionSourceEnabled(
  userId: string,
  source: Pick<CognitionSourceRef, 'kind' | 'id'> & Partial<Pick<CognitionSourceRef, 'locator'>>,
): Promise<boolean> {
  // Legacy (taxonomyVersion 1) evidence refs predate source controls, which are
  // keyed only by the v2 taxonomy. They cannot have a control record, so they
  // are not disabled by one; querying the v2 control API with a legacy kind
  // would throw and make every legacy-backed asset unmanageable.
  if (!isSourceType(source.kind)) return true;
  const control = await readCognitionSourceControl(userId, source);
  if (control && control.availability !== 'active') return false;
  if (source.locator) return await isCognitionSourceEnabled(userId, { kind: 'conversation', id: source.locator.conversationId })
    && await isCognitionSourceEnabled(userId, { kind: 'conversation', id: cognitionMessageSourceId(source.locator.conversationId, source.locator.messageId) });
  return true;
}

/** Message-level controls for one frozen capture set. Match both the stored
 *  locator and the stable source id so controls created before the locator
 *  field existed still invalidate the message. */
export async function listDisabledCognitionMessageIds(
  userId: string,
  conversationId: string,
  messageIds: readonly string[],
): Promise<Set<string>> {
  const wanted = new Set(messageIds);
  if (!safeId(conversationId) || !wanted.size) return new Set();
  const disabled = new Set<string>();
  // Frozen capture identities already identify the exact records. Never parse
  // another conversation's control to decide whether this source is usable.
  for (const messageId of wanted) {
    if (!safeId(messageId)) { disabled.add(messageId); continue; }
    try {
      const control = await readCognitionSourceControl(userId, {
        kind: 'conversation', id: cognitionMessageSourceId(conversationId, messageId),
      });
      if (control && control.availability !== 'active') disabled.add(messageId);
    } catch {
      // A corrupt present record holds this related source; absence is legacy.
      disabled.add(messageId);
    }
  }
  return disabled;
}

export async function removeCognitionSource(
  userId: string,
  sourceInput: CognitionSourceRef,
  _revokeAssets: boolean,
): Promise<RemoveCognitionSourceResult> {
  const source = requireCatalogSource(sourceInput);
  const control = await setSourceControl(userId, source, 'removed');
  const assets = await listKnowledgeRecords(userId);
  const affected = assets.filter(asset => asset.evidenceRefs.some(ref => cognitionSourceDependsOn(ref, source)));
  const affectedAssetIds = affected.map((asset) => asset.id);
  // 旧资产生命周期已只读；注入时由 source availability 直接判定不可用。
  return { control, affectedAssetIds, downgradedAssetIds: [], pausedAssetIds: [],
    revokedAssetIds: [], failedAssetIds: [] };
}

export async function previewCognitionSourceRemoval(
  userId: string,
  sourceInput: CognitionSourceRef,
): Promise<CognitionSourceRemovalImpact> {
  const source = requireCatalogSource(sourceInput);
  const assets = await listKnowledgeRecords(userId);
  const affected = assets.filter(asset => asset.evidenceRefs.some(ref => cognitionSourceDependsOn(ref, source)));
  return {
    affectedAssetCount: affected.length,
    revocableAssetCount: affected.filter((asset) => asset.status !== 'revoked').length,
  };
}

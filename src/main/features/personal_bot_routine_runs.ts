/** A1: one machine-local ledger; no dispatch/config/Run work under its lock.
 * V2 graph: waiting_decision -> reserved|skipped|blocked|cancelled;
 * reserved -> creating_conversation|awaiting_reconciliation|skipped|blocked|cancelled;
 * creating_conversation -> conversation_bound|awaiting_reconciliation|blocked|failed|cancelled;
 * conversation_bound -> submitting|awaiting_reconciliation|blocked|failed|cancelled;
 * submitting -> dispatched|awaiting_reconciliation|failed|cancelled;
 * dispatched -> awaiting_reconciliation|completed|failed|cancelled;
 * awaiting_reconciliation -> dispatched|completed|failed|cancelled|blocked.
 * Same-phase receipt enrichment is allowed, but known receipt bindings never
 * change and terminal phases never regress. Revision increments only on CAS.
 * Event triggers are readable format reservations, never executable here.
 * Preserve every unmodified byte/EOL/extension. Unknown/damaged/duplicate rows
 * deny all mutation. An uncertain write grants no executable reservation.
 */
import * as fsp from 'node:fs/promises';

import { nowIso, safeId, genId12, writeTextAtomicSync } from '../storage';
import { cogSeedRequestFingerprint } from './cogseed_backend/request-fingerprint';
import { fileEditLock } from '../util/locks';
import { userPersonalBotRoutineRunsFile } from '../paths';
import { createLogger } from '../logger';

const log = createLogger('personal_bot_routine_runs');

export type PersonalBotRoutineRunSource = 'normal_schedule' | 'resume_catchup' | 'manual_trial' | 'manual_replay';

export type PersonalBotRoutineRunStatus =
  | 'reserved'
  | 'dispatched'
  | 'completed'
  | 'failed'
  | 'awaiting_reconciliation'
  | 'skipped'
  | 'blocked'
  | 'cancelled';

export interface PersonalBotRoutineRun {
  schemaVersion: 1;
  routineId: string;
  /** UTC 计划时间。与 routineId 一起构成触发点主键。 */
  plannedAtUtc: string;
  source: PersonalBotRoutineRunSource;
  status: PersonalBotRoutineRunStatus;
  recordedAt: string;
  /** 派发时用的稳定会话与请求引用，供重启后核对原任务。 */
  conversationId?: string;
  requestId?: string;
  taskId?: string;
  /** 跳过/阻断/待核对的原因码（不含用户内容）。 */
  reason?: string;
}

export type PersonalBotMissedRunPolicy = 'skip' | 'run_once' | 'ask';

/** 漏跑策略：默认跳过；`run_once` 只补最近一个触发点；`ask` 由用户决定。 */
export function decideMissedRunAction(
  policy: PersonalBotMissedRunPolicy,
  missedCount: number,
): 'skip' | 'run_once' | 'ask' {
  if (missedCount <= 0) return 'skip';
  if (policy === 'run_once') return 'run_once';
  if (policy === 'ask') return 'ask';
  return 'skip';
}

export type PersonalBotTriggerStatus = 'pending' | 'run' | 'skipped';

/**
 * 三次以上连续漏跑时，只有最近一个触发点可补，更早的记错过。
 *
 * 输入按时间正序；`run` 的那个点被选中，其余记 `skipped`（不是"没发生"，
 * 而是"按策略不补"）。同一个触发点不会出现两次 `run`。
 */
export function planMissedTriggerPoints(
  plannedTimes: readonly string[],
  policy: PersonalBotMissedRunPolicy,
): Array<{ plannedAtUtc: string; status: PersonalBotTriggerStatus }> {
  const sorted = [...plannedTimes].sort();
  const action = decideMissedRunAction(policy, sorted.length);
  const latest = sorted.length ? sorted[sorted.length - 1] : '';
  return sorted.map((plannedAtUtc) => {
    if (action === 'run_once' && plannedAtUtc === latest) return { plannedAtUtc, status: 'run' as const };
    if (action === 'ask' && plannedAtUtc === latest) return { plannedAtUtc, status: 'pending' as const };
    return { plannedAtUtc, status: 'skipped' as const };
  });
}

export type RoutineTrigger =
  | { kind: 'time'; plannedAtUtc: string }
  | { kind: 'trial'; requestId: string }
  | { kind: 'task_completed'; rootTaskId: string; eventId: string; generation: number };
export type RoutinePhase =
  | 'waiting_decision' | 'reserved' | 'creating_conversation' | 'conversation_bound'
  | 'submitting' | 'dispatched' | 'awaiting_reconciliation' | 'skipped' | 'blocked'
  | 'completed' | 'failed' | 'cancelled';
export interface RoutineDecisionConfirmation { kind: 'ask_once'; confirmedAtUtc: string; waitingRevision: number }
export interface RoutineRunV2 {
  schemaVersion: 2; routineId: string; trigger: RoutineTrigger; runKey: string;
  generation: number; configFingerprint: string; source: PersonalBotRoutineRunSource;
  phase: RoutinePhase; recordedAt: string; revision: number;
  decisionConfirmation?: RoutineDecisionConfirmation;
  submitRequestId: string; intendedConversationId: string;
  conversationId?: string; acceptedRunId?: string; acceptedMessageId?: string; rootRequestId?: string; rootTaskId?: string;
  executionStatus?: 'created' | 'queued' | 'running' | 'background' | 'waiting_user'
    | 'recoverable' | 'completed' | 'failed' | 'cancelled';
  reason?: string;
}
const sources = ['normal_schedule','resume_catchup','manual_trial','manual_replay'] as const;
const phases = ['waiting_decision','reserved','creating_conversation','conversation_bound','submitting','dispatched','awaiting_reconciliation','skipped','blocked','completed','failed','cancelled'] as const;
const v1Statuses = ['reserved','dispatched','completed','failed','awaiting_reconciliation','skipped','blocked','cancelled'] as const;
const executionStatuses = ['created','queued','running','background','waiting_user','recoverable','completed','failed','cancelled'] as const;
const terminal = new Set<RoutinePhase>(['skipped','blocked','completed','failed','cancelled']);
const graph: Record<RoutinePhase, readonly RoutinePhase[]> = {
  waiting_decision:['reserved','skipped','blocked','cancelled'],
  reserved:['creating_conversation','awaiting_reconciliation','skipped','blocked','cancelled'],
  creating_conversation:['conversation_bound','awaiting_reconciliation','blocked','failed','cancelled'],
  conversation_bound:['submitting','awaiting_reconciliation','blocked','failed','cancelled'],
  submitting:['dispatched','awaiting_reconciliation','failed','cancelled'],
  dispatched:['awaiting_reconciliation','completed','failed','cancelled'],
  awaiting_reconciliation:['dispatched','completed','failed','cancelled','blocked'],
  skipped:[],blocked:[],completed:[],failed:[],cancelled:[],
};
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const member = <T extends string>(v: unknown, values: readonly T[]): v is T => typeof v === 'string' && values.some(value=>value===v);
const token = (v: unknown): v is string => typeof v === 'string' && safeId(v);
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
const reason = (v: unknown): boolean => v === undefined || typeof v === 'string' && v.length <= 512 && !v.includes('\0');
function utc(v: unknown): string | null {
  if(typeof v !== 'string' || !v.trim())return null;
  const d=new Date(v);return Number.isFinite(d.getTime())?d.toISOString():null;
}
function normaliseTrigger(v: unknown): RoutineTrigger | null {
  if(!object(v))return null;
  if(v.kind==='time' && Object.keys(v).every(k=>['kind','plannedAtUtc'].includes(k))){const at=utc(v.plannedAtUtc);return at?{kind:'time',plannedAtUtc:at}:null;}
  if(v.kind==='trial' && Object.keys(v).every(k=>['kind','requestId'].includes(k)) && token(v.requestId))return {kind:'trial',requestId:v.requestId};
  if(v.kind==='task_completed' && Object.keys(v).every(k=>['kind','rootTaskId','eventId','generation'].includes(k))
    && token(v.rootTaskId) && token(v.eventId) && positive(v.generation))return {kind:'task_completed',rootTaskId:v.rootTaskId,eventId:v.eventId,generation:v.generation};
  return null;
}
export function routineTriggerKey(value: RoutineTrigger): string {
  const t=normaliseTrigger(value);if(!t)throw new Error('routine_trigger_invalid');
  return JSON.stringify(t.kind==='time'?['time',t.plannedAtUtc]:t.kind==='trial'?['trial',t.requestId]:['task_completed',t.rootTaskId,t.eventId,t.generation]);
}
function submitId(routineId:string,runKey:string,generation:number):string {
  return 'req-routine-'+cogSeedRequestFingerprint('submit',{routineOrigin:true,routineId,runKey,generation}).slice(0,24);
}
function normaliseRun(raw: unknown): PersonalBotRoutineRun | null {
  if(!object(raw) || raw.schemaVersion!==1 || !token(raw.routineId) || !utc(raw.plannedAtUtc)
    || typeof raw.plannedAtUtc!=='string' || !member(raw.source,sources) || !member(raw.status,v1Statuses)
    || typeof raw.recordedAt!=='string' || !reason(raw.reason)
    || ['conversationId','requestId','taskId'].some(k=>raw[k]!==undefined&&!token(raw[k])))return null;
  return {schemaVersion:1,routineId:raw.routineId,plannedAtUtc:raw.plannedAtUtc,source:raw.source,status:raw.status,recordedAt:raw.recordedAt,
    ...(typeof raw.conversationId==='string'?{conversationId:raw.conversationId}:{}),
    ...(typeof raw.requestId==='string'?{requestId:raw.requestId}:{}),
    ...(typeof raw.taskId==='string'?{taskId:raw.taskId}:{}),...(typeof raw.reason==='string'?{reason:raw.reason}:{})};
}
function normaliseV2(raw: unknown): RoutineRunV2 | null {
  if(!object(raw) || raw.schemaVersion!==2 || !token(raw.routineId) || !positive(raw.generation) || !positive(raw.revision)
    || typeof raw.configFingerprint!=='string' || !/^[a-f0-9]{64}$/.test(raw.configFingerprint)
    || !member(raw.source,sources) || !member(raw.phase,phases) || typeof raw.recordedAt!=='string' || !utc(raw.recordedAt)
    || !token(raw.submitRequestId) || !token(raw.intendedConversationId) || typeof raw.runKey!=='string' || !reason(raw.reason)
    || ['conversationId','acceptedRunId','acceptedMessageId','rootRequestId','rootTaskId'].some(k=>raw[k]!==undefined&&!token(raw[k]))
    || raw.executionStatus!==undefined&&!member(raw.executionStatus,executionStatuses))return null;
  const trigger=normaliseTrigger(raw.trigger);if(!trigger || routineTriggerKey(trigger)!==raw.runKey
    || raw.submitRequestId!==submitId(raw.routineId,raw.runKey,raw.generation)
    || trigger.kind==='task_completed'&&trigger.generation!==raw.generation
    || raw.conversationId!==undefined&&raw.conversationId!==raw.intendedConversationId
    || raw.rootRequestId!==undefined && (typeof raw.acceptedMessageId==='string'
      ? !raw.acceptedRunId || raw.rootRequestId!==`req-followup-${raw.acceptedMessageId}`
      : typeof raw.acceptedRunId==='string' && raw.rootRequestId!==`req-groupchat-run-${raw.acceptedRunId}` || typeof raw.rootRequestId==='string' && raw.rootRequestId.startsWith('req-followup-')))return null;
  const confirmation=raw.decisionConfirmation;
  if(confirmation!==undefined && (!object(confirmation) || Object.keys(confirmation).sort().join(',')!=='confirmedAtUtc,kind,waitingRevision'
    || confirmation.kind!=='ask_once' || !positive(confirmation.waitingRevision) || confirmation.waitingRevision>=raw.revision
    || typeof confirmation.confirmedAtUtc!=='string' || utc(confirmation.confirmedAtUtc)!==confirmation.confirmedAtUtc
    || trigger.kind!=='time' || raw.phase==='waiting_decision'))return null;
  return {schemaVersion:2,routineId:raw.routineId,trigger,runKey:raw.runKey,generation:raw.generation,configFingerprint:raw.configFingerprint,
    source:raw.source,phase:raw.phase,recordedAt:raw.recordedAt,revision:raw.revision,
    ...(object(confirmation)?{decisionConfirmation:{kind:'ask_once' as const,confirmedAtUtc:String(confirmation.confirmedAtUtc),waitingRevision:Number(confirmation.waitingRevision)}}:{}),submitRequestId:raw.submitRequestId,intendedConversationId:raw.intendedConversationId,
    ...(typeof raw.conversationId==='string'?{conversationId:raw.conversationId}:{}),...(typeof raw.acceptedRunId==='string'?{acceptedRunId:raw.acceptedRunId}:{}),...(typeof raw.acceptedMessageId==='string'?{acceptedMessageId:raw.acceptedMessageId}:{}),
    ...(typeof raw.rootRequestId==='string'?{rootRequestId:raw.rootRequestId}:{}),...(typeof raw.rootTaskId==='string'?{rootTaskId:raw.rootTaskId}:{}),
    ...(member(raw.executionStatus,executionStatuses)?{executionStatus:raw.executionStatus}:{}),...(typeof raw.reason==='string'?{reason:raw.reason}:{})};
}
type KnownRun = PersonalBotRoutineRun | RoutineRunV2;
interface LedgerLine { start:number; contentEnd:number; end:number; raw?:Record<string,unknown>; run?:KnownRun }
interface LedgerDocument { bytes:Buffer; lines:LedgerLine[]; issues:Array<{line:number;reason:string}> }
function occupancy(run:KnownRun):string {
  return JSON.stringify([run.routineId,run.schemaVersion===1?routineTriggerKey({kind:'time',plannedAtUtc:run.plannedAtUtc}):run.runKey]);
}
async function readDocument(userId:string):Promise<LedgerDocument>{
  let bytes:Buffer;try{bytes=await fsp.readFile(userPersonalBotRoutineRunsFile(userId));}catch(e){if((e as NodeJS.ErrnoException).code!=='ENOENT')throw e;bytes=Buffer.alloc(0);}
  const doc:LedgerDocument={bytes,lines:[],issues:[]},seen=new Set<string>();let start=0;
  while(start<bytes.length){
    const lf=bytes.indexOf(10,start),end=lf<0?bytes.length:lf+1;
    const contentEnd=lf<0?end:lf>start&&bytes[lf-1]===13?lf-1:lf;
    const line:LedgerLine={start,contentEnd,end};doc.lines.push(line);
    const content=bytes.subarray(start,contentEnd),text=content.toString('utf8');
    if(text.trim()){
      try{
        if(!Buffer.from(text).equals(content))throw new Error('invalid_utf8');
        const raw:unknown=JSON.parse(text),run=normaliseRun(raw)||normaliseV2(raw);
        if(!object(raw)||!run)throw new Error('unknown_or_invalid_row');
        line.raw=raw;line.run=run;const key=occupancy(run);
        if(seen.has(key))doc.issues.push({line:doc.lines.length,reason:'duplicate_identity'});seen.add(key);
      }catch{doc.issues.push({line:doc.lines.length,reason:'unknown_or_invalid_row'});}
    }
    start=end;
  }
  return doc;
}
function assertReadable(doc:LedgerDocument):void {if(doc.issues.length)throw new Error('routine_ledger_unreadable');}
export async function readRoutineLedger(userId:string):Promise<{runs:KnownRun[];issues:LedgerDocument['issues']}>{
  const doc=await readDocument(userId);return {runs:doc.lines.flatMap(l=>l.run?[l.run]:[]),issues:doc.issues};
}
function writeRow(userId:string,doc:LedgerDocument,row:Record<string,unknown>|KnownRun,line?:LedgerLine):void{
  const body=Buffer.from(JSON.stringify(row));
  const next=line?Buffer.concat([doc.bytes.subarray(0,line.start),body,doc.bytes.subarray(line.contentEnd)])
    :Buffer.concat([doc.bytes,doc.bytes.length&&doc.bytes[doc.bytes.length-1]!==10?Buffer.from('\n'):Buffer.alloc(0),body,Buffer.from('\n')]);
  try{writeTextAtomicSync(userPersonalBotRoutineRunsFile(userId),next);}catch{throw new Error('routine_ledger_write_uncertain');}
}
function project(run:KnownRun):PersonalBotRoutineRun|null{
  if(run.schemaVersion===1)return run;if(run.trigger.kind!=='time')return null;
  const status=member(run.phase,v1Statuses)?run.phase:run.phase==='waiting_decision'?'awaiting_reconciliation':'reserved';
  return {schemaVersion:1,routineId:run.routineId,plannedAtUtc:run.trigger.plannedAtUtc,source:run.source,status,recordedAt:run.recordedAt,
    ...(run.conversationId?{conversationId:run.conversationId}:{}),requestId:run.submitRequestId,...(run.rootTaskId?{taskId:run.rootTaskId}:{}),...(run.reason?{reason:run.reason}:{})};
}
export function routineRunKey(routineId:string,plannedAtUtc:string):string{return `${routineId}@${utc(plannedAtUtc)||plannedAtUtc}`;}
export async function listRoutineRuns(userId:string,routineId:string,limit=50):Promise<PersonalBotRoutineRun[]>{
  if(!safeId(routineId))return [];const {runs}=await readRoutineLedger(userId);
  const rows=runs.filter(r=>r.routineId===routineId).flatMap(r=>{const p=project(r);return p?[p]:[];});
  rows.sort((a,b)=>(utc(b.plannedAtUtc)||'').localeCompare(utc(a.plannedAtUtc)||''));return limit>0?rows.slice(0,limit):rows;
}
export async function readRoutineRun(userId:string,routineId:string,plannedAtUtc:string):Promise<PersonalBotRoutineRun|null>{
  return (await listRoutineRuns(userId,routineId,0)).find(r=>utc(r.plannedAtUtc)===utc(plannedAtUtc))??null;
}
async function readLedger(userId:string):Promise<PersonalBotRoutineRun[]>{
  const doc=await readDocument(userId);assertReadable(doc);return doc.lines.flatMap(l=>l.run?.schemaVersion===1?[l.run]:[]);
}
export interface ReserveRoutineRunInput {routineId:string;plannedAtUtc:string;source:PersonalBotRoutineRunSource;conversationId?:string;requestId?:string}
export type ReserveRoutineRunResult = {ok:true;run:PersonalBotRoutineRun}|{ok:false;reason:'invalid'|'already_reserved'|'routine_ledger_unreadable'|'routine_ledger_write_uncertain';run?:PersonalBotRoutineRun};
export async function reserveRoutineRun(userId:string,input:ReserveRoutineRunInput):Promise<ReserveRoutineRunResult>{
  const at=utc(input.plannedAtUtc);if(!token(input.routineId)||!at||!member(input.source,sources))return {ok:false,reason:'invalid'};
  return fileEditLock(userPersonalBotRoutineRunsFile(userId)).runExclusive(async()=>{
    const doc=await readDocument(userId);if(doc.issues.length)return {ok:false as const,reason:'routine_ledger_unreadable' as const};
    const key=JSON.stringify([input.routineId,routineTriggerKey({kind:'time',plannedAtUtc:at})]),existing=doc.lines.find(l=>l.run&&occupancy(l.run)===key)?.run;
    if(existing)return {ok:false as const,reason:'already_reserved' as const,...(project(existing)?{run:project(existing)!}:{})};
    const run:PersonalBotRoutineRun={schemaVersion:1,routineId:input.routineId,plannedAtUtc:at,source:input.source,status:'reserved',recordedAt:nowIso(),
      ...(token(input.conversationId)?{conversationId:input.conversationId}:{}),...(token(input.requestId)?{requestId:input.requestId}:{})};
    try{writeRow(userId,doc,run);}catch{return {ok:false as const,reason:'routine_ledger_write_uncertain' as const};}return {ok:true as const,run};
  });
}
export async function updateRoutineRun(userId:string,routineId:string,plannedAtUtc:string,
  patch:Partial<Pick<PersonalBotRoutineRun,'status'|'taskId'|'reason'|'conversationId'|'requestId'>>):Promise<PersonalBotRoutineRun|null>{
  if(!token(routineId)||!utc(plannedAtUtc))return null;
  return fileEditLock(userPersonalBotRoutineRunsFile(userId)).runExclusive(async()=>{
    const doc=await readDocument(userId);assertReadable(doc);const line=doc.lines.find(l=>l.run?.schemaVersion===1&&l.run.routineId===routineId&&utc(l.run.plannedAtUtc)===utc(plannedAtUtc));
    if(!line?.run||line.run.schemaVersion!==1)return null;const current=line.run;
    if(Object.keys(patch).some(k=>!['status','taskId','reason','conversationId','requestId'].includes(k)))throw new Error('routine_identity_immutable');
    if(terminal.has(current.status)&&patch.status&&patch.status!==current.status)return current;
    for(const k of ['taskId','conversationId','requestId'] as const)if(current[k]!==undefined&&k in patch&&patch[k]!==current[k])throw new Error('routine_receipt_conflict');
    const raw={...line.raw,...patch},next=normaliseRun(raw);if(!next)throw new Error('routine_patch_invalid');writeRow(userId,doc,raw,line);return next;
  });
}
/** Full rows remain accepted; absent stable identities are generated once for
 * callers preparing a new reservation. Duplicates never allocate a new CID. */
type RoutineReservationV2 = Omit<RoutineRunV2,'revision'|'submitRequestId'|'intendedConversationId'> & Partial<Pick<RoutineRunV2,'submitRequestId'|'intendedConversationId'>>;
export async function reserveRoutineRunV2(userId:string,input:RoutineReservationV2,isCurrent?:()=>boolean):Promise<{ok:true;run:RoutineRunV2}|{ok:false;reason:string}>{
  if('decisionConfirmation' in input)return {ok:false,reason:'invalid'};
  const trigger=normaliseTrigger(input.trigger);if(!trigger)return {ok:false,reason:'invalid'};
  if(trigger.kind==='task_completed')return {ok:false,reason:'unsupported_trigger'};
  return fileEditLock(userPersonalBotRoutineRunsFile(userId)).runExclusive(async()=>{
    const doc=await readDocument(userId);if(doc.issues.length)return {ok:false as const,reason:'routine_ledger_unreadable'};
    const runKey=routineTriggerKey(trigger);if(doc.lines.some(l=>l.run&&l.run.routineId===input.routineId&&occupancy(l.run)===JSON.stringify([input.routineId,runKey])))return {ok:false as const,reason:'already_reserved'};
    const raw={...input,trigger,revision:1,submitRequestId:input.submitRequestId??submitId(input.routineId,runKey,input.generation),intendedConversationId:input.intendedConversationId??genId12()};
    const run=normaliseV2(raw);if(!run||!['reserved','waiting_decision','skipped','blocked'].includes(run.phase))return {ok:false as const,reason:'invalid'};
    // Host-only synchronous final fence after the ledger-lock/read await. It
    // reads current config without taking its queue; never serialized/granted.
    if(isCurrent){try{if(!isCurrent())return {ok:false as const,reason:'routine_reservation_changed'};}catch{return {ok:false as const,reason:'routine_reservation_changed'};}}
    try{writeRow(userId,doc,raw);}catch{return {ok:false as const,reason:'routine_ledger_write_uncertain'};}return {ok:true as const,run};
  });
}
/** Only this owning CAS mints one scheduling decision; no external effects under lock. */
export async function confirmRoutineDecisionV2(userId:string,routineId:string,runKey:string,expectedRevision:number):Promise<RoutineRunV2>{
  return fileEditLock(userPersonalBotRoutineRunsFile(userId)).runExclusive(async()=>{
    const doc=await readDocument(userId);assertReadable(doc);
    const line=doc.lines.find(l=>l.run?.schemaVersion===2&&l.run.routineId===routineId&&l.run.runKey===runKey);
    if(!line?.run||line.run.schemaVersion!==2)throw new Error('routine_run_missing');
    const row=line.run;
    if(row.revision!==expectedRevision || row.phase!=='waiting_decision' || row.trigger.kind!=='time' || row.decisionConfirmation)throw new Error('already_dispatched');
    const raw={...line.raw,phase:'reserved',revision:row.revision+1,decisionConfirmation:{kind:'ask_once',confirmedAtUtc:new Date().toISOString(),waitingRevision:row.revision}};
    const next=normaliseV2(raw);if(!next)throw new Error('routine_patch_invalid');writeRow(userId,doc,raw,line);return next;
  });
}
export async function readRoutineRunV2(userId:string,routineId:string,runKey:string):Promise<RoutineRunV2|null>{
  const {runs}=await readRoutineLedger(userId);return runs.find((r):r is RoutineRunV2=>r.schemaVersion===2&&r.routineId===routineId&&r.runKey===runKey)??null;
}
/** Optional host-only synchronous scope guard; never persisted or authority.
 * External receipt reads finish before this lock; only current checks run here. */
export async function transitionRoutineRunV2(userId:string,routineId:string,runKey:string,expectedRevision:number,patch:Partial<RoutineRunV2>,isCurrent?:()=>boolean):Promise<RoutineRunV2>{
  return fileEditLock(userPersonalBotRoutineRunsFile(userId)).runExclusive(async()=>{
    const doc=await readDocument(userId);if(isCurrent&&!isCurrent())throw new Error('routine_receipt_scope_changed');
    assertReadable(doc);const line=doc.lines.find(l=>l.run?.schemaVersion===2&&l.run.routineId===routineId&&l.run.runKey===runKey);
    if(!line?.run||line.run.schemaVersion!==2)throw new Error('routine_run_missing');const current=line.run;
    if(current.trigger.kind==='task_completed')throw new Error('unsupported_trigger');
    if(current.revision!==expectedRevision)throw new Error('routine_revision_conflict');
    if(Object.keys(patch).some(k=>!['phase','conversationId','acceptedRunId','acceptedMessageId','rootRequestId','rootTaskId','executionStatus','reason'].includes(k)))throw new Error('routine_identity_immutable');
    if(current.phase==='waiting_decision'&&patch.phase==='reserved')throw new Error('routine_confirmation_required');
    if(patch.phase!==undefined&&patch.phase!==current.phase){
      if(terminal.has(current.phase))throw new Error('routine_terminal_regression');
      if(!member(patch.phase,phases)||!graph[current.phase].includes(patch.phase))throw new Error('routine_phase_invalid');
    }
    for(const k of ['conversationId','acceptedRunId','acceptedMessageId','rootRequestId','rootTaskId'] as const)if(current[k]!==undefined&&k in patch&&current[k]!==patch[k])throw new Error('routine_receipt_conflict');
    if(current.executionStatus&&['completed','failed','cancelled'].includes(current.executionStatus)&&'executionStatus' in patch&&patch.executionStatus!==current.executionStatus)throw new Error('routine_terminal_regression');
    const raw={...line.raw,...patch,revision:current.revision+1},next=normaliseV2(raw);if(!next)throw new Error('routine_patch_invalid');
    if(isCurrent&&!isCurrent())throw new Error('routine_receipt_scope_changed');
    writeRow(userId,doc,raw,line);return next;
  });
}

export type ReconcileLookup =
  | { state: 'found'; taskId?: string }
  | { state: 'not_sent' }
  | { state: 'unknown' };

export interface ReconcileOptions {
  routineId?: string;
  resolveRequest: (request: { requestId?: string; conversationId?: string; plannedAtUtc: string }) => Promise<ReconcileLookup>;
}

/**
 * 重启/唤醒后的核对。
 *
 * 只处理 `reserved`（派发前占位、未落回执）与 `dispatched`（已派发但没等到
 * 终态）：查到原任务就补上 taskId；确认没发出就结束这次触发点；**确认不了
 * 就停在待核对**——绝不重发。
 */
export async function reconcileRoutineRuns(
  userId: string,
  options: ReconcileOptions,
): Promise<{ checked: number; awaiting: number; completed: number }> {
  const rows = (await readLedger(userId))
    .filter((row) => !options.routineId || row.routineId === options.routineId)
    .filter((row) => row.status === 'reserved' || row.status === 'dispatched');
  let awaiting = 0;
  let completed = 0;
  for (const row of rows) {
    let lookup: ReconcileLookup;
    try {
      lookup = await options.resolveRequest({
        ...(row.requestId ? { requestId: row.requestId } : {}),
        ...(row.conversationId ? { conversationId: row.conversationId } : {}),
        plannedAtUtc: row.plannedAtUtc,
      });
    } catch (error) {
      log.warn('routine run reconciliation lookup failed', {
        routine: row.routineId,
        error: error instanceof Error ? error.message : String(error),
      });
      lookup = { state: 'unknown' };
    }
    if (lookup.state === 'found') {
      await updateRoutineRun(userId, row.routineId, row.plannedAtUtc, {
        status: 'dispatched',
        ...(lookup.taskId ? { taskId: lookup.taskId } : {}),
      });
      completed += 1;
      continue;
    }
    if (lookup.state === 'not_sent') {
      await updateRoutineRun(userId, row.routineId, row.plannedAtUtc, { status: 'skipped', reason: 'not_sent' });
      completed += 1;
      continue;
    }
    await updateRoutineRun(userId, row.routineId, row.plannedAtUtc, {
      status: 'awaiting_reconciliation',
      reason: 'result_unknown',
    });
    awaiting += 1;
  }
  return { checked: rows.length, awaiting, completed };
}

export type RoutineScheduleLike =
  | { type: 'one_time'; at: string }
  | { type: 'daily'; hour: number; minute: number }
  | { type: 'weekly'; weekday: number; hour: number; minute: number }
  | { type: 'monthly'; day: number; hour: number; minute: number };

/** Latest local calendar boundary, O(1), with no history cutoff. DST uses the
 * same local Date constructor as existing future timers (one canonical key). */
export function latestRoutineBoundary(schedule:RoutineScheduleLike|null|undefined,now:Date):string|null{
  if(!schedule||!Number.isFinite(now.getTime()))return null;
  if(schedule.type==='one_time'){const at=Date.parse(schedule.at);return Number.isFinite(at)&&at<=now.getTime()?new Date(at).toISOString():null;}
  const {hour,minute}=schedule;if(!Number.isInteger(hour)||hour<0||hour>23||!Number.isInteger(minute)||minute<0||minute>59)return null;
  let at:Date;
  if(schedule.type==='monthly'){
    if(!Number.isInteger(schedule.day)||schedule.day<1||schedule.day>31)return null;
    const month=(offset:number)=>{const y=now.getFullYear(),m=now.getMonth()+offset;return new Date(y,m,Math.min(schedule.day,new Date(y,m+1,0).getDate()),hour,minute);};
    at=month(0);if(at>now)at=month(-1);
  }else if(schedule.type==='weekly'){
    if(!Number.isInteger(schedule.weekday)||schedule.weekday<0||schedule.weekday>6)return null;
    const back=(now.getDay()-schedule.weekday+7)%7;at=new Date(now.getFullYear(),now.getMonth(),now.getDate()-back,hour,minute);
    if(at>now)at=new Date(now.getFullYear(),now.getMonth(),now.getDate()-back-7,hour,minute);
  }else{at=new Date(now.getFullYear(),now.getMonth(),now.getDate(),hour,minute);if(at>now)at=new Date(now.getFullYear(),now.getMonth(),now.getDate()-1,hour,minute);}
  return at.toISOString();
}
/** Explicit replay is strictly past and bounded: day/week14d, month31d, one-time30d. */
export function latestMissedBoundary(schedule:RoutineScheduleLike|null|undefined,now:Date,opts:{lastRunAt?:string;lookbackDays?:number}={}):string|null{
  if(!schedule)return null;
  const at=latestRoutineBoundary(schedule,new Date(now.getTime()-1));if(!at)return null;
  const days=schedule.type==='one_time'?30:schedule.type==='monthly'?31:Math.max(1,Math.min(90,opts.lookbackDays??14));
  return now.getTime()-Date.parse(at)>days*86400000 || opts.lastRunAt&&Date.parse(at)<=Date.parse(opts.lastRunAt)?null:at;
}

/** 最近一个"错过的、且从未派发过"的触发点（供补跑用）。 */
export async function latestReplayableMissedRun(
  userId: string,
  routineId: string,
  missedTimes: readonly string[],
): Promise<string | null> {
  if (!safeId(routineId) || !missedTimes.length) return null;
  const { runs, issues } = await readRoutineLedger(userId);
  if (issues.length) return null;
  const taken = new Set(runs.filter(row=>row.routineId===routineId).flatMap(row=>row.schemaVersion===1?[utc(row.plannedAtUtc)]:row.trigger.kind==='time'?[row.trigger.plannedAtUtc]:[]));
  const free = [...missedTimes].sort().filter(time=>!!utc(time)&&!taken.has(utc(time)));
  return free.length ? free[free.length - 1] : null;
}

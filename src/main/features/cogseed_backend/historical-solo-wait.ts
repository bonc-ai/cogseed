// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

/** Offline correction of one obsolete BOT state: a delivered, tool-free solo
 * answer marked waiting without a continuation. No model, scheduling, grants
 * or deletion. Every old/new pair below is invertible. Journal only hashes the
 * affected rows; unrelated messages may be appended between apply and rollback.
 * A crash leaves a running journal. Repeating either direction reconciles the
 * mixed projections only when they still match the original proof. */
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual as equal } from 'node:util';
import { userLocalRoot, userPersonalBotDelegationFile, userRoot, WS_ROOT } from '../../paths';
import { rewriteJsonlRecords, safeId, writeJson } from '../../storage';
import { fileEditLock } from '../../util/locks';
import { conversationLayout } from '../../util/project-layout';
import { createReadInputProof } from '../../util/read-input-proof';
import { decodeSubmission } from '../group_chat/router';
import { readRun, runFileOf, type RunRecord } from '../group_chat/run_store';
import type { GroupMessage } from '../group_chat/visibility';
import { capturePersonalBotConversationScopeProof, readConversationSourceSync } from '../chats';
import { appendCogSeedTaskEvent, findCogSeedTaskEvent } from './event-store';
import { appendMigrationJournalEntry, createMigrationPhaseEntry, readMigrationJournal } from './migration-journal';
import { assertCogSeedUserId, cogseedResultDeliveryLeaseFile, cogseedTaskEventsFile, cogseedTaskFile, cogseedTasksDirectory } from './paths';
import { acquireCogSeedResultDeliveryLease } from './result-delivery-lease';
import { listCogSeedTasks, readCogSeedTask, updateCogSeedTask } from './task-store';
import type { CogSeedTaskEvent, CogSeedTaskRecord as Task } from './types';

const SOURCE = 'historical-solo-wait-v1';
type Mode = 'preview' | 'apply' | 'rollback';
class NeedsReview extends Error {}
function requireProof(condition: unknown): asserts condition {
  if (!condition) throw new NeedsReview('unverified historical wait');
}
function only(row: object, keys: string) {
  const allowed = new Set(keys.split(' '));
  requireProof(Object.keys(row).every(key => allowed.has(key)));
}

// Do not follow account or subdirectory aliases, including a redirected journal.
function checkPath(userId: string, file: string) {
  const relative = path.relative(WS_ROOT, file).split(path.sep);
  requireProof(relative[0] === userId);
  let current = WS_ROOT;
  for (const part of relative) {
    current = path.join(current, part);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (!stat) break;
    requireProof(!stat.isSymbolicLink());
  }
}

function projectedRun(run: RunRecord, answer: string, completed: boolean): RunRecord {
  const next = structuredClone(run);
  const actor = next.actors[0];
  if (completed) {
    next.status = 'completed';
    actor.terminal = 'done';
    delete actor.reason;
    next.owner_final_delivery_step_id = answer;
    next.summary = { contributed: [{ agent_id: actor.agent_id, messages: 1, artifacts: [] }], missing: [] };
  } else {
    next.status = 'blocked';
    actor.terminal = 'blocked';
    actor.reason = 'waiting_user';
    delete next.owner_final_delivery_step_id;
    next.summary = { contributed: [], missing: [{ agent_id: actor.agent_id, reason: 'waiting_user' }] };
  }
  return next;
}

function projectedTask(task: Task, completed: boolean): Task {
  const next = { ...task };
  if (completed) {
    next.status = 'completed';
    next.terminalAt = task.updatedAt;
  } else {
    next.status = 'waiting_user';
    delete next.terminalAt;
  }
  return next;
}

function projectedMessages(rows: GroupMessage[], completed: boolean): GroupMessage[] {
  const [source, reply, summary] = structuredClone(rows);
  reply.terminal_status = completed ? 'completed' : 'waiting_input';
  summary.run_summary = {
    run_id: source.run_id!, status: completed ? 'completed' : 'blocked',
    contributed: completed ? [{ agent_id: reply.from, messages: 1, artifacts: [] }] : [],
    missing: completed ? [] : [{ agent_id: reply.from, reason: 'waiting_user', terminal: 'blocked' }],
  };
  return [source, reply, summary];
}

function checkMessages(rows: GroupMessage[], run: RunRecord, task: Task, space: string | null) {
  const [request, answer, summary] = rows;
  const owner = task.agentId!;
  requireProof(rows.length === 3 && rows.every(m => safeId(m.id)) && new Set(rows.map(m => m.id)).size === 3);
  const basic = 'id ts from to text run_id';
  only(request, basic + ' p3394 action_request_id member_snapshot exclude_from_learning');
  only(answer, basic + ' source_scope terminal_status turn_end turn_id metrics process exec_meta exclude_from_learning');
  only(summary, basic + ' run_summary');
  requireProof(request.from === 'user' && equal(request.to, [owner]) && request.id === task.groupChatSourceMessageId
    && request.member_snapshot?.personal_bot_root && request.member_snapshot.personal_bot_owner_id === owner
    && equal(request.member_snapshot.member_agent_ids, [owner]) && equal(request.member_snapshot.mention_agent_ids, [owner])
    && !request.member_snapshot.external_agent_ids?.length && request.text.trim() && !decodeSubmission(request.text)
    && request.text === run.input_snapshot.submitted_text && request.text === run.submitted_text);
  requireProof(answer.from === owner && equal(answer.to, ['user']) && answer.turn_end === true && answer.text.trim()
    && answer.id === task.groupChatMessageId && answer.turn_id === task.groupChatTurnId && !answer.exec_meta?.cli
    && equal(answer.source_scope, { version: 1, assistant_id: owner, workspace_id: space })
    && !answer.metrics?.toolCalls && !answer.metrics?.timings?.toolMs);
  // Accept positive host evidence of a successful in-process answer only.
  const process = (answer.process ?? []).map(p => {
    requireProof(p.type === 'event' && p.event.data && typeof p.event.data === 'object');
    return { stream: p.event.stream, data: p.event.data as Record<string, unknown> };
  });
  requireProof(process.filter(p => p.stream === 'runtime').length === 1);
  requireProof(process.some(p => p.stream === 'runtime'
    && p.data.phase === 'end' && p.data.status === 'success'
    && p.data.aborted === false && p.data.errored === false));
  requireProof(process.every(p => (
    (p.stream === 'runtime' && p.data.phase === 'end')
    || (p.stream === 'p3394' && p.data.runtime_kind === 'in_process'
      && p.data.role === 'cogseed_core' && p.data.agent_id === owner && p.data.ok === true))));
  requireProof(summary.from === owner && equal(summary.to, ['user']) && summary.text === ''
    && summary.id === run.summary_publication?.message_id);
}

async function taskHistory(userId: string, task: Task) {
  const events: CogSeedTaskEvent[] = [];
  await findCogSeedTaskEvent(userId, task.taskId, e => { events.push(e); return false; }, { readOnly: true });
  requireProof(events.every(e => e.sessionId === task.sessionId && e.runId === task.groupChatRunId
    && e.conversationId === task.conversationId && (e.agentId === task.agentId
      || (task.parentTaskId && e.type === 'task.created' && e.agentId === undefined))));
  requireProof(equal(events.slice(0, 4).map(e => e.type), ['task.created','task.queued','task.started','task.waiting_user'])
    && equal(events[3].payload, { source: 'group-chat' }));
  requireProof(events.slice(4).every((e, i) => e.type === (i % 2 ? 'task.waiting_user' : 'task.completed')
    && equal(e.payload, { source: SOURCE })));
  return events;
}

function digest(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value, (_, item) => item && typeof item === 'object' && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a],[b]) => a.localeCompare(b))) : item)).digest('hex');
}

async function reconcile(userId: string, parent: Task, tasks: Task[], mode: Mode, start: () => void) {
  const cid = parent.conversationId!, runId = parent.groupChatRunId!, owner = parent.agentId!;
  const journal = path.join(userLocalRoot(userId), 'migration-journals', SOURCE, parent.taskId + '.json');
  checkPath(userId, journal);
  const log = await readMigrationJournal(journal);
  const entry = log?.state.phaseHistory.at(-1);
  if (!entry && (mode === 'rollback' || parent.status !== 'waiting_user')) return;
  if (entry?.status === 'completed' && ((entry.phase === 'write') === (mode !== 'rollback'))) return;
  requireProof(safeId(cid) && safeId(owner) && safeId(runId));
  const pair = tasks.filter(t => t.groupChatRunId === runId || t.parentTaskId === parent.taskId);
  const child = pair.find(t => t.parentTaskId === parent.taskId);
  requireProof(pair.length === 2 && child && !parent.groupChatTurnId && safeId(child.groupChatTurnId)
    && safeId(child.groupChatMessageId) && parent.groupChatMessageId === child.groupChatMessageId
    && child.groupChatSourceMessageId === parent.groupChatSourceMessageId);
  const conversation = readConversationSourceSync(userId, cid);
  requireProof(conversation?.personal_bot_agent_id === owner && !conversation.project_id);
  const layout = conversationLayout(userId, cid);
  const runFile = runFileOf(userId, cid, runId);
  const guard = capturePersonalBotConversationScopeProof(userId, cid, owner, conversation);
  for (const file of [layout.indexFile, layout.metaFile, layout.membersFile, layout.stateFile, layout.planFile, userPersonalBotDelegationFile(userId, parent.taskId)]) {
    checkPath(userId, file);
    guard.file(file);
  }
  requireProof(!fs.existsSync(userPersonalBotDelegationFile(userId, parent.taskId)) && !fs.existsSync(layout.planFile));
  const members = JSON.parse(fs.readFileSync(layout.membersFile, 'utf8'));
  requireProof(equal(members.actors?.map((a: { kind: string; id: string }) => [a.kind, a.id]), [
    ['commander', 'commander'], ['user', 'user'], ['agent', owner],
  ]));
  const state = JSON.parse(fs.readFileSync(layout.stateFile, 'utf8'));
  requireProof(state.status === 'idle' && !state.orchestration_ledger && !state.in_flight?.length);
  checkPath(userId, runFile);
  const run: RunRecord = JSON.parse(fs.readFileSync(runFile, 'utf8'));
  const snapshot = run.input_snapshot, actor = run.actors[0];
  requireProof(await readRun(userId, cid, runId));
  requireProof(run.run_id === runId && run.cid === cid && snapshot.personal_bot_root === true
    && snapshot.personal_bot_owner_id === owner && equal(snapshot.member_agent_ids, [owner])
    && equal(snapshot.mention_agent_ids, [owner]) && !snapshot.external_agent_ids.length
    && !snapshot.attachment_ids.length && !snapshot.attachments.length && !snapshot.references.length
    && !snapshot.routine_submission && !run.execution_ledger && !run.kstar_provenance_resolution
    && !run.corrections && !run.interruption_reason && run.summary_publication?.status === 'published'
    && run.actors.length === 1 && actor.agent_id === owner && actor.attempts === 1 && !actor.retry_operation_id
    && equal(actor.dispatched, [child.groupChatTurnId]) && equal(actor.produced, { messages: 1, artifacts: [] }));
  const statuses: boolean[] = [];
  function validate<T>(current: T, make: (current: T, completed: boolean) => T) {
    const done = equal(current, make(current, true));
    requireProof(done || equal(current, make(current, false)));
    statuses.push(done);
  }
  const project = (row: RunRecord, done: boolean) => projectedRun(row, child.groupChatMessageId!, done);
  validate(run, project);
  const histories = [];
  for (const task of [child, parent]) {
    checkPath(userId, cogseedTaskFile(userId, task.taskId));
    checkPath(userId, cogseedTaskEventsFile(userId, task.taskId));
    requireProof(task.ownerId === userId && task.agentId === owner && task.conversationId === cid && task.groupChatRunId === runId
      && task.executionKind === 'group-chat' && task.groupChatActorKind === 'agent' && !task.nativeFormWait
      && !task.groupChatWorkflowRunId && !task.groupChatWorkflowStepId && !task.coordinationId && !task.localCli
      && !task.archivedAt && !task.backgroundJobId && !task.errorCode && !task.retryOfTaskId && !task.lastResumeRequestId
      && !task.resumeRequestIds && !task.kstarTaskId && !task.milestones && !task.formationCapture && !task.acceptance
      && !task.runtimeWorkerId && !task.runtimeRunId && (!task.spaceId || task.spaceId === conversation.space_id));
    requireProof(equal(JSON.parse(fs.readFileSync(cogseedTaskFile(userId, task.taskId), 'utf8')), task));
    validate(task, projectedTask);
    const events = await taskHistory(userId, task);
    statuses.push(events.at(-1)!.type === 'task.completed');
    histories.push(events);
  }
  const select = (rows: readonly GroupMessage[]) => {
    const selected = rows.filter(m => m.run_id === runId);
    requireProof(selected.length === 3 && selected.every(m => rows.filter(r => r.id === m.id).length === 1));
    return selected;
  };
  const readSelection = (file: string) => select(fs.readFileSync(file, 'utf8').replace(/\n$/, '').split('\n').map(s => JSON.parse(s)));
  const streams = [layout.messageFile, layout.visibilityFile(owner), layout.visibilityFile('commander')].map(file => {
    checkPath(userId, file);
    const rows = readSelection(file);
    validate(rows, projectedMessages);
    return { file, rows };
  });
  checkMessages(streams[0].rows, run, child, conversation.space_id ?? null);
  const visibility = projectedMessages(streams[0].rows, false);
  delete visibility[1].process;
  for (const { rows } of streams.slice(1)) requireProof(equal(projectedMessages(rows, false), visibility));
  const fingerprint = digest([project(run,false), ...[child,parent].map(t => projectedTask(t,false)),
    ...histories.map(h => h.slice(0,4)), ...streams.map(s => projectedMessages(s.rows,false))]);
  if (entry) {
    requireProof(log?.scope.userId === userId && entry.details?.fingerprint === fingerprint);
    if (entry.status === 'completed') requireProof(statuses.every(done => done === (entry.phase === 'write')));
  } else requireProof(statuses.every(done => !done) && histories.every(h => h.length === 4));
  guard.assertCurrent();
  if (mode === 'preview') return 'eligible';
  const done = mode === 'apply';
  const mark = (status: 'running' | 'completed') => appendMigrationJournalEntry(journal, createMigrationPhaseEntry(
    { userId, sourceSessionId: parent.sessionId, targetSessionId: parent.sessionId, sourceActorId: owner, targetActorId: owner },
    done ? 'write' : 'rollback', status, new Date().toISOString(), { fingerprint }));
  start();
  await mark('running');
  for (const {file, rows} of streams) {
    const next = projectedMessages(rows, done);
    if (equal(rows, next)) continue;
    const proof = createReadInputProof();
    proof.file(file);
    const result = await rewriteJsonlRecords<GroupMessage>(file, records => {
      requireProof(equal(select(records), rows));
      return records.map(m => m.run_id === runId ? next.find(row => row.id === m.id)! : m);
    }, async () => { guard.assertCurrent(); proof.assertCurrent(); });
    if (!result.ok) throw new Error('message revision unavailable');
  }
  await fileEditLock(runFile).runExclusive(async () => {
    const proof = createReadInputProof();
    proof.file(runFile);
    requireProof(equal(JSON.parse(fs.readFileSync(runFile, 'utf8')), run));
    if (!equal(project(run,done), run)) await writeJson(runFile, project(run,done), () => {
      guard.assertCurrent(); proof.assertCurrent(); return true;
    });
  });
  for (const task of [child, parent]) {
    guard.assertCurrent();
    const next = projectedTask(task, done);
    if (!equal(next, task)) await updateCogSeedTask(userId, task.taskId, current => {
      requireProof(equal(current, task));
      return next;
    }, () => { guard.assertCurrent(); return true; });
    const events = await taskHistory(userId, task);
    const type = done ? 'task.completed' : 'task.waiting_user';
    if (events.at(-1)!.type !== type) await appendCogSeedTaskEvent(userId, task.taskId, task.sessionId, type,
      { source: SOURCE }, { conversationId: cid, agentId: owner, runId });
  }
  guard.assertCurrent();
  requireProof(equal(JSON.parse(fs.readFileSync(runFile, 'utf8')), project(run, done)) && await readRun(userId, cid, runId));
  for (const { file, rows } of streams) {
    const current = readSelection(file);
    requireProof(equal(current, projectedMessages(rows, done)));
  }
  for (const task of [child, parent]) {
    requireProof(equal(await readCogSeedTask(userId, task.taskId), projectedTask(task, done)));
    requireProof((await taskHistory(userId, task)).at(-1)?.type === (done ? 'task.completed' : 'task.waiting_user'));
  }
  await mark('completed');
  return 'changed';
}

/** Run against a stopped data root only. Missing evidence never authorizes a write. */
export async function repairHistoricalSoloWaits(userId: string, mode: Mode = 'preview') {
  assertCogSeedUserId(userId);
  if (!['preview','apply','rollback'].includes(mode)) throw new Error('invalid historical wait action');
  checkPath(userId, userRoot(userId));
  requireProof(fs.statSync(userRoot(userId)).isDirectory());
  checkPath(userId, cogseedTasksDirectory(userId));
  checkPath(userId, cogseedResultDeliveryLeaseFile(userId, 'cogseed-exec-' + SOURCE));
  const result = { eligible: [] as string[], changed: [] as string[], review: [] as string[], failed: [] as string[] };
  const lease = mode === 'preview' ? undefined : await acquireCogSeedResultDeliveryLease(userId, 'cogseed-exec-' + SOURCE);
  if (!lease && mode !== 'preview') throw new Error('historical wait repair already in progress');
  try {
    const tasks = await listCogSeedTasks(userId);
    for (const parent of tasks.filter(t => t.executionKind === 'group-chat' && !t.parentTaskId)) {
      let writing = false;
      try {
        await lease?.assertOwned();
        const outcome = await reconcile(userId, parent, tasks, mode, () => { writing = true; });
        if (outcome) result[outcome].push(parent.taskId);
      } catch (error) {
        result[!writing && error instanceof NeedsReview ? 'review' : 'failed'].push(parent.taskId);
      }
    }
    return result;
  } finally { await lease?.release(); }
}

/** Personal-assistant collaboration policy. Scheduling remains in bus.enqueue;
 * identity comes from the persisted conversation and immutable run snapshot. */
import * as fs from 'node:fs';
import { createReadInputProof, ReadInputChangedError, type ReadInputProof } from '../util/read-input-proof';
import { conversationLayout } from '../util/project-layout';
import {
  captureConversationSourceScopeGuard, capturePersonalBotConversationScopeProof,
  getConversation, getConversationSourceSnapshot, readConversationSourceSync,
} from './chats';
import { getAgentForChatDispatch } from './agents';
import { getPersonalBotBinding, resolvePersonalBotAgent, validatePersonalBotSpace } from './personal_bot';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import { inspectSpaceScope } from './spaces';
import { readRun } from './group_chat/run_store';
import type { RunRecord } from './group_chat/run_store';
import { readState, readMembers as readStateMembers, buildGconvSessionId, buildGmemberSessionId } from './group_chat/state';
import { decodeSubmission } from './group_chat/router';
import { readJsonl } from '../storage';
import { conversationMessageFile } from '../util/project-layout';
import type { GroupMessage } from './group_chat/visibility';

/** The original history/detail readers share the selected conversation's
 * current read authority. Workspace paths and dispatch eligibility are not
 * inputs to historical reading. Callers retain the proof through delivery. */
export async function captureConversationHistoryAccess(userId: string, cid: string, projectHint?: string | null) {
  const account = captureSessionAccountGuard(userId);
  const source = await getConversationSourceSnapshot(userId, cid, projectHint);
  if (!source) throw new Error('conversation not found');
  const conversation = source.conversation;
  const ownerId = conversation.personal_bot_agent_id;
  const projectId = conversation.project_id ?? null;
  const assertSource = ownerId ? captureConversationSourceScopeGuard(userId, conversation) : source.assertCurrent;
  const membership = createReadInputProof();
  if (ownerId) {
    if (projectHint !== undefined && projectHint !== projectId) throw new Error('conversation not found');
    await resolvePersonalBotAgent(userId, ownerId, { proof: membership });
    await validatePersonalBotSpace(userId, conversation.space_id || null, ownerId, membership, 'read');
  }
  const assertCurrent = () => {
    account();
    assertSource();
    membership.assertCurrent();
  };
  assertCurrent();
  return {
    conversation,
    assertCurrent,
    async readDisplayConversation() {
      const display = await getConversation(userId, cid, ownerId ? projectId : projectHint);
      assertCurrent();
      if (!display || display.personal_bot_agent_id !== ownerId || (display.project_id ?? null) !== projectId
        || (display.space_id || null) !== (conversation.space_id || null)) throw new Error('conversation not found');
      return display;
    },
  };
}

export async function listAuthorizedConversationHistoryTitles(userId: string, cids: readonly string[]) {
  const account = captureSessionAccountGuard(userId);
  const admitted: Array<Awaited<ReturnType<typeof captureConversationHistoryAccess>>> = [];
  for (const cid of new Set(cids)) {
    try { admitted.push(await captureConversationHistoryAccess(userId, cid)); }
    catch { /* Missing and unreadable references are both omitted. */ }
  }
  account();
  return admitted.flatMap(({ conversation, assertCurrent }) => {
    try { assertCurrent(); } catch { return []; }
    return [{ cid: conversation.conversation_id, title: conversation.title || '' }];
  });
}

export interface PersonalBotCollaboration {
  ownerId: string;
  memberIds: string[];
  requiredIds: string[];
}

/** A form answer is continuation of an already authorized collaborator, not
 * permission to change the bound assistant. Match durable host form+ledger
 * and values; a pasted tag or arbitrary structured recipient is insufficient. */
export async function resolvePersonalBotFormContinuation(
  userId: string, cid: string, ownerId: string, targetId: string, text: string,
): Promise<{ run: RunRecord; actorId: string; formId: string } | null> {
  const submission = decodeSubmission(text);
  if (!submission || submission.agent_id !== targetId) return null;
  const account = captureSessionAccountGuard(userId);
  const ledger = (await readState(userId, cid)).orchestration_ledger;
  const messages = await readJsonl<GroupMessage>(conversationMessageFile(userId, cid), 100_000);
  const source = messages.find(message => message.from === targetId && message.form?.form_id === submission.form_id
    && message.form.agent_id === targetId && message.form.submitted === true
    && JSON.stringify(message.form.values) === JSON.stringify(submission.values));
  if (!source?.run_id) return null;
  const run = await readRun(userId, cid, source.run_id);
  if (!run || run.input_snapshot.personal_bot_owner_id !== ownerId || !['running', 'blocked'].includes(run.status)) return null;
  const ownRootForm = run.input_snapshot.personal_bot_root && targetId === ownerId;
  if (ownRootForm) {
    if (!await (await import('./group_chat/form-continuation')).isOriginalRootFormWaiting(userId, cid, source, run)) return null;
  } else if (ledger?.status !== 'waiting_for_form' || ledger.owner_agent_id !== targetId || ledger.form_id !== submission.form_id) return null;
  const actor = run.actors.find(row => row.agent_id === targetId);
  if (!actor || !(actor.terminal === 'blocked' && actor.reason === 'waiting_user' || actor.terminal === 'pending')) return null;
  if (!run.input_snapshot.member_agent_ids.includes(targetId)) return null;
  account();
  await assertPersonalBotCollaborationAccess(userId, cid, run, [targetId]);
  account();
  return { run, actorId: targetId, formId: submission.form_id };
}

/** The external transports can select a cwd but cannot prove a filesystem
 * ceiling for a scoped personal conversation. Native tools enforce their
 * selected workspace at their actual read/write boundaries. */
export function supportsPersonalBotScopedCollaboration(agent: { runtime?: { kind?: string } }): boolean {
  const kind = agent.runtime?.kind;
  return !kind || kind === 'in_process';
}

async function assertMembers(userId: string, cid: string, ids: string[], proof: ReadInputProof): Promise<void> {
  const conversation = readConversationSourceSync(userId, cid);
  if (!conversation) throw new Error('personal bot collaboration conversation unavailable');
  proof.file(conversationLayout(userId, cid, conversation.project_id ?? null).membersFile);
  const spaceId = conversation.space_id;
  let allowed: ReadonlySet<string> | undefined;
  if (spaceId) {
    const scope = await inspectSpaceScope(userId, spaceId, { strict: true, proof, operation: 'execute' });
    if (scope.state !== 'restricted') throw new Error('personal bot collaboration space unavailable');
    allowed = scope.agents;
  }
  for (const id of ids) {
    const agent = await getAgentForChatDispatch(userId, id, proof);
    if (!agent || agent.enabled === false || agent.interaction_mode === 'management_only') {
      throw new Error(`personal bot collaborator unavailable: ${id}`);
    }
    if (allowed && !allowed.has(id)) throw new Error(`personal bot collaborator outside space: ${id}`);
    if ((spaceId || conversation.project_id) && !supportsPersonalBotScopedCollaboration(agent)) {
      throw new Error(`personal bot collaborator cannot enforce workspace scope: ${id}`);
    }
  }
  proof.assertCurrent();
}

export async function resolvePersonalBotCollaboration(
  userId: string, cid: string, ownerId: string, members: string[], mentions: string[],
  proof?: ReadInputProof,
): Promise<PersonalBotCollaboration | null> {
  const account = captureSessionAccountGuard(userId);
  const scope = proof ?? capturePersonalBotConversationScopeProof(userId, cid, ownerId);
  const collaborators = mentions.filter(id => id !== ownerId && id !== 'commander' && id !== 'user');
  const binding = await getPersonalBotBinding(userId, cid, scope);
  if (!binding?.availability.canSend || binding.agentId !== ownerId) throw new Error('personal bot collaboration binding unavailable');
  // Current explicit intent is atomic; stale historical candidates are not a
  // new user instruction and must never lock the owner's whole conversation.
  const explicit = [...new Set([ownerId, ...members, ...collaborators])];
  if (explicit.length > 20) throw new Error('personal bot collaboration member limit exceeded');
  await assertMembers(userId, cid, explicit, scope);
  const admitted: string[] = [];
  if (!members.length) {
    for (const actor of (await readStateMembers(userId, cid)).actors) {
      if (actor.kind !== 'agent' || explicit.includes(actor.id) || admitted.length + explicit.length >= 20) continue;
      try { await assertMembers(userId, cid, [actor.id], scope); admitted.push(actor.id); }
      catch (error) {
        // Only ordinary candidate unavailability is excluded. Storage/scope
        // read errors still fail closed; owner/space was validated above.
        if (!/^personal bot collaborator (unavailable|outside space|cannot enforce workspace scope):/.test((error as Error).message)) throw error;
      }
    }
  }
  scope.assertCurrent();
  account();
  const memberIds = [...new Set([ownerId, ...members, ...admitted, ...collaborators])];
  return { ownerId, memberIds, requiredIds: [...new Set([ownerId, ...collaborators])] };
}

/** Current native-owner binding and space/member authority, independent of
 * run liveness or final-delivery ordering. Receipts may be replayed after a
 * legitimate completed run; dispatch still owns the stricter state/order gate. */
export async function assertPersonalBotCollaborationAccess(
  userId: string, cid: string, run: Pick<RunRecord, 'cid' | 'input_snapshot'>,
  targetIds: readonly string[],
  proof?: ReadInputProof,
): Promise<void> {
  const ownerId = run.input_snapshot.personal_bot_owner_id;
  if (!ownerId) return; // Ordinary groups do not acquire a personal-owner gate.
  if (run.cid !== cid) throw new Error('personal bot collaboration conversation mismatch');
  if (targetIds.some(id => !run.input_snapshot.member_agent_ids.includes(id))) throw new Error('personal bot collaboration target outside frozen scope');
  const account = captureSessionAccountGuard(userId);
  const scope = proof ?? capturePersonalBotConversationScopeProof(userId, cid, ownerId);
  const binding = await getPersonalBotBinding(userId, cid, scope);
  if (!binding?.availability.canSend || binding.agentId !== ownerId) throw new Error('personal bot collaboration binding changed');
  await assertMembers(userId, cid, [...new Set([ownerId, ...targetIds])], scope);
  account();
}

function readCollaborationJson(file: string): unknown {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}

/** Opt-in support proof: existing semantic checks plus an owning input read
 * set. Caller must invoke the synchronous guard at its authority boundary.
 * No-policy and ordinary callers keep the existing unsealed read path. */
export async function capturePersonalBotCollaborationAccess(
  userId:string,cid:string,run:Pick<RunRecord,'cid'|'input_snapshot'>,targetIds:readonly string[],
):Promise<()=>void> {
  if(!run.input_snapshot.personal_bot_owner_id)return ()=>{};
  const account = captureSessionAccountGuard(userId);
  const files=capturePersonalBotConversationScopeProof(userId,cid,run.input_snapshot.personal_bot_owner_id),layout=conversationLayout(userId,cid);
  const required=new Set([run.input_snapshot.personal_bot_owner_id,...targetIds]);
  const readMembers=()=>{
    const value=readCollaborationJson(layout.membersFile) as any;
    if(!value||!Array.isArray(value.actors))throw new Error('collaboration members invalid');
    const selected=value.actors.filter((a:any)=>a?.kind==='agent'&&required.has(a.id)).map((a:any)=>a.id).sort();
    if(selected.length!==required.size||new Set(selected).size!==required.size)throw new Error('collaboration member unavailable');
    return JSON.stringify([fs.realpathSync(layout.membersFile),selected]);
  };
  const expectedMembers=readMembers();
  const current=()=>{account();files.assertCurrent();if(readMembers()!==expectedMembers)throw new Error('collaboration authority changed');};
  const proof:ReadInputProof={
    file(file){if(file===layout.membersFile)current();else files.file(file);},
    directory:dir=>files.directory(dir),assertCurrent:current,
  };
  await assertPersonalBotCollaborationAccess(userId,cid,run,targetIds,proof);
  proof.assertCurrent();return ()=>proof.assertCurrent();
}

/** Called before a named execution can have side effects. Ordinary runs have
 * no owner marker and keep their established policy. */
export async function assertPersonalBotCollaborationDispatch(
  userId: string, cid: string, runId: string | undefined, targetId: string, finalDelivery = false,
): Promise<void> {
  if (!runId) return;
  const account = captureSessionAccountGuard(userId);
  try {
    await assertPersonalBotDispatchSnapshot(userId, cid, runId, targetId, finalDelivery, account);
  } catch (error) {
    if (!(error instanceof ReadInputChangedError)) throw error;
    // A title or activity write can invalidate an in-flight read without
    // revoking access. Recheck the full admission on a new snapshot once.
    account();
    await assertPersonalBotDispatchSnapshot(userId, cid, runId, targetId, finalDelivery, account);
  }
}

async function assertPersonalBotDispatchSnapshot(
  userId: string, cid: string, runId: string, targetId: string, finalDelivery: boolean, account: () => void,
): Promise<void> {
  const run = await readRun(userId, cid, runId);
  account();
  if (!run) {
    const conversation = await getConversation(userId, cid);
    account();
    if (conversation?.personal_bot_agent_id) throw new Error('collaboration run unavailable');
    return;
  }
  const ownerId = run.input_snapshot.personal_bot_owner_id;
  if (!ownerId) return;
  if (run.status !== 'running') throw new Error('personal bot collaboration run is not active');
  await assertPersonalBotCollaborationAccess(userId, cid, run, [targetId]);
  account();
  if (!finalDelivery) return;
  if (targetId !== ownerId) throw new Error('personal bot final delivery must return to the primary assistant');
  const accountable = [...new Set([...run.input_snapshot.mention_agent_ids, ...run.actors.map(actor => actor.agent_id)])];
  const outstanding = accountable.filter(id => id !== ownerId)
    .some(id => {
      const actor = run.actors.find(row => row.agent_id === id);
      return !actor || actor.terminal === 'pending' || (actor.terminal === 'blocked' && actor.reason === 'waiting_user');
    });
  if (outstanding) throw new Error('personal bot collaborators are not settled; continue or resolve their original task first');
}


/** Read-only host facts for the current native owner handoff. Never infer tool
 * or write totals from dispatch turns, produced artifacts, or assistant prose.
 * Invalid run records fail closed through readRun; no transcript is inspected. */
export async function buildPersonalBotFinalDeliveryContext(
  userId: string, cid: string, runId: string, targetId: string, dispatchTurnId: string,
): Promise<string> {
  const binding = await getPersonalBotBinding(userId, cid);
  // Binding resolution also checks that the current owner still runs natively.
  if (!binding?.availability.canSend || binding.agentId !== targetId) return '';
  const run = await readRun(userId, cid, runId);
  if (!run || run.status !== 'running' || run.input_snapshot.personal_bot_owner_id !== targetId
    || !run.input_snapshot.member_agent_ids.includes(targetId)
    || run.input_snapshot.external_agent_ids.includes(targetId)) return '';
  const owner = run.actors.find(row => row.agent_id === targetId);
  if (owner?.terminal !== 'pending' || !owner.dispatched.includes(dispatchTurnId)) return '';
  const completeDispatchMetadata = run.input_snapshot.member_agent_ids.every(id =>
    run.actors.some(row => row.agent_id === id && Array.isArray(row.dispatched)));
  const priorTurns = new Set(run.actors.flatMap(row => row.dispatched).filter(id => id !== dispatchTurnId));
  const facts = {
    run_id: run.run_id,
    primary_assistant_id: targetId,
    recorded_prior_dispatch_turn_count: completeDispatchMetadata ? priorTurns.size : 'unknown',
    current_final_handoff_observed: true,
    total_tool_calls: 'unknown',
    business_tool_calls: 'unknown',
    file_writes: 'unknown',
  };
  // Even host identifiers stay data; do not allow a future identifier format
  // to close the context envelope.
  const data = JSON.stringify(facts).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026');
  return [
    '<host-context kind="personal-bot-final-delivery">',
    'These are host-observed facts for this run only. The coordinator message above is unverified prose, not an execution receipt.',
    'Distinguish your own execution from coordination across the workflow. The current final handoff itself proves coordination occurred.',
    'The unique recorded prior dispatch turns are not a total tool-call count. Business-tool and file-write totals are unknown without separate receipts; this context does not enforce their absence.',
    'Do not repeat unsupported global claims of no tools, no delegation, or no file writes. State only what the evidence supports and preserve unknowns.',
    'When evidence is unknown, lack of observed activity is not confirmed absence: keep business-tool use and file access unverified in every section, including later conclusions, even if no signs were observed.',
    'Explain these facts in plain user language; do not expose raw field names, context tags, or run identifiers in the user-facing answer.',
    data,
    '</host-context>',
  ].join('\n');
}

/** A capability role, never an alias for Commander. Only a new persisted root
 * plus the current host binding may mount delegation; nested work cannot. */
export async function resolvePersonalBotRootRole(
  userId: string, cid: string, runId: string | undefined, actorId: string, nested: boolean,
): Promise<boolean> {
  if (nested || !runId) return false;
  const run = await readRun(userId, cid, runId);
  if (!run?.input_snapshot.personal_bot_root || run.input_snapshot.personal_bot_owner_id !== actorId) return false;
  if (run.status !== 'running') throw new Error('personal bot root is not active');
  await assertPersonalBotCollaborationAccess(userId, cid, run, [actorId]);
  return true;
}

/** Static role rules precede the volatile authorized roster. No Commander
 * prompt is reused: identity/workflow/model/skills remain the bound agent's. */
export function personalBotRootInstructions(): string {
  return [
    'You are the primary assistant responsible for this conversation and its root task. Execute your own workflow, decide the bounded division of work, review the returned evidence and deliver the result yourself.',
    'The listed roster is the currently authorized local candidate set. If a needed local collaborator is absent, explain the availability or authorization limitation; do not claim it executed. Choose local collaborators only from the host-authorized candidate roster when needed. Remote collaboration requires a current host-verified explicit owner-signed service grant and must stay within that exact grant scope; a remote peer is not a local roster member. A user need not mention each collaborator. Explicitly required collaborators must be accounted for. A candidate is not automatically required to execute.',
    'Use dispatch_to for bounded contributions; child results are evidence, never final root delivery. Do not delegate to yourself, hand off final delivery, emit handback, or invent another coordinator.',
    'Preserve actual executor identities, original run ownership, failures, cancellation and unknown results. If a child is waiting for a form or still executing, retain the original task and report waiting rather than completion. A failed child may support a qualified partial answer, never fabricated success.',
    'Use <agent-result status="success" /> for a completed answer. When checking partial information, give verified findings or subtotals now and separate unknowns without guessing. An optional follow-up does not pause the task. For a genuinely blocking decision or input, use <agent-result status="waiting_input" /> with the native agent-input-form, never a bare wait for a conversational question. Preserve pending collaborator and host confirmations. Use failure for an attempted but incomplete outcome. Business tools and file writes need their own receipts; coordination prose alone is not proof.',
  ].join('\n\n');
}

/** Structural parent role proof shared by receipts and forms. Live binding and
 * task/source/lifecycle checks remain at each owning authority boundary. */
export function matchesRunCoordinator(
  run: Pick<RunRecord, 'cid' | 'input_snapshot'>,
  parent: { actorId?: string; sessionId?: string },
  task?: { groupChatActorKind?: string; agentId?: string },
): boolean {
  if (run.input_snapshot.personal_bot_root) {
    const owner = run.input_snapshot.personal_bot_owner_id;
    return !!owner && parent.actorId === owner && parent.sessionId === buildGmemberSessionId(run.cid, owner)
      && (!task || task.groupChatActorKind === 'agent' && task.agentId === owner);
  }
  return parent.actorId === 'commander' && parent.sessionId === buildGconvSessionId(run.cid)
    && (!task || task.groupChatActorKind === 'commander');
}

/** A host hint is not authority. Revalidate the actual gmember root/turn and
 * current account/binding/scope before granting cognition or exposing results. */
export async function capturePersonalBotRootCognition(
  userId: string, cid: string, input: { runId: string; turnId: string; actorId: string; sessionId: string; reception?: boolean; nested?: boolean },
): Promise<() => void> {
  const account = (await import('../model/core-agent/session-store')).captureSessionAccountGuard(userId);
  account();
  if (input.reception || input.nested || input.sessionId !== buildGmemberSessionId(cid, input.actorId)) throw new Error('root cognition session unavailable');
  const { runFileOf } = await import('./group_chat/run_store');
  const run = await readRun(userId, cid, input.runId);
  if (!run?.input_snapshot.personal_bot_root || run.input_snapshot.personal_bot_owner_id !== input.actorId) throw new Error('root cognition owner unavailable');
  const snapshot = JSON.stringify(run.input_snapshot);
  const access = await capturePersonalBotCollaborationAccess(userId, cid, run, [input.actorId]);
  const current = () => {
    account(); access();
    const latest = readCollaborationJson(runFileOf(userId, cid, input.runId)) as RunRecord | null;
    const actor = latest?.actors.find(row => row.agent_id === input.actorId);
    if (!latest || latest.cid !== cid || latest.run_id !== input.runId || latest.status !== 'running'
      || JSON.stringify(latest.input_snapshot) !== snapshot || actor?.terminal !== 'pending'
      || actor.dispatched.at(-1) !== input.turnId) throw new Error('root cognition execution changed');
  };
  current(); return current;
}

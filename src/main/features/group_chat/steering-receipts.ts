import * as fs from 'node:fs';
import * as path from 'node:path';
import { userLocalRoot } from '../../paths';
import { readJson, readJsonSync, safeId, writeJsonSync } from '../../storage';
import { cogSeedRequestFingerprint } from '../cogseed_backend/request-fingerprint';
import type { PersonalSteerScope } from '../../../shared/group-work';
import type { RunRecord } from './run_store';
import type { GroupSteeringSubmitInput } from './group-steering';

interface SteeringReceipt extends GroupSteeringSubmitInput {
  cid: string;
  actorId: string;
  state: 'pending' | 'taken' | 'consumed' | 'missed';
  fingerprint: string;
  createdAt: number;
}

function topicRoot(userId: string, cid: string) {
  if (!safeId(cid)) throw new Error('invalid steering topic');
  return path.join(userLocalRoot(userId), 'group-steering', cid);
}

function directory(userId: string, cid: string, runId: string, turnId: string) {
  if (![runId, turnId].every(safeId)) throw new Error('invalid steering scope');
  return path.join(topicRoot(userId, cid), runId, turnId);
}

function fingerprint(row: Omit<SteeringReceipt, 'state' | 'fingerprint' | 'createdAt'>) {
  const { cid, runId, turnId, actorId, requestId, content } = row;
  return cogSeedRequestFingerprint('submit', { cid, runId, turnId, actorId, requestId, content });
}

// The staged text survives interruption between the two atomic writes. Once
// the receipt exists it is authoritative and only the pointer is retained.
// A conversation has more than one window/attempt, so the pointer is a small
// ledger instead of a single slot: each entry is independent and dismissing
// one must not lose the other pending or missed drafts. `staged` is kept on
// the entry written before its receipt file, so a crash between the two
// writes still returns the original text. Top-level identity is retained for
// readers written before the ledger existed.
type DraftPointer = Pick<SteeringReceipt, 'runId' | 'turnId' | 'requestId' | 'fingerprint'> & {
  staged?: SteeringReceipt;
};
type DraftPointerFile = DraftPointer & { version?: number; entries?: unknown };
const MAX_STEERING_DRAFTS = 12;

function readPointer(userId: string, cid: string) {
  return readJsonSync<DraftPointerFile>(path.join(topicRoot(userId, cid), 'draft.json'), { strict: true });
}

function pointer(value: unknown): DraftPointer | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return;
  const row = value as Partial<DraftPointer>;
  if (typeof row.runId !== 'string' || !safeId(row.runId)
    || typeof row.turnId !== 'string' || !safeId(row.turnId)
    || typeof row.requestId !== 'string' || !safeId(row.requestId)
    || typeof row.fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(row.fingerprint)) return;
  return {
    runId: row.runId, turnId: row.turnId, requestId: row.requestId, fingerprint: row.fingerprint,
    ...(row.staged && typeof row.staged === 'object' ? { staged: row.staged } : {}),
  };
}

function pointerEntries(raw: DraftPointerFile | undefined): DraftPointer[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return [];
  const nested = Array.isArray(raw.entries) ? raw.entries : [];
  const result: DraftPointer[] = [];
  const seen = new Set<string>();
  for (const candidate of [raw, ...nested]) {
    const entry = pointer(candidate);
    if (!entry || seen.has(entry.requestId)) continue;
    seen.add(entry.requestId);
    result.push(entry);
  }
  return result;
}

function draftForPointer(userId: string, cid: string, ref: DraftPointer): SteeringReceipt | undefined {
  const location = path.join(directory(userId, cid, ref.runId, ref.turnId), `${ref.requestId}.json`);
  const row = fs.existsSync(location) ? readJsonSync<SteeringReceipt>(location, { strict: true }) : ref.staged;
  if (row?.cid !== cid || row.runId !== ref.runId || row.turnId !== ref.turnId || row.requestId !== ref.requestId
    || row.fingerprint !== ref.fingerprint || fingerprint(row) !== ref.fingerprint
    || !['pending', 'taken', 'missed'].includes(row.state)) return;
  return row;
}

/** Every unresolved draft for the conversation, newest first. `pending` and
 * `taken` remain visible so the user can reconcile them; a consumed receipt
 * is finished history and is never offered as a draft again. */
export function steeringDrafts(userId: string, cid: string): SteeringReceipt[] {
  const rows: SteeringReceipt[] = [];
  for (const ref of pointerEntries(readPointer(userId, cid))) {
    let row: SteeringReceipt | undefined;
    try { row = draftForPointer(userId, cid, ref); } catch { row = undefined; }
    if (row) rows.push(row);
  }
  return rows;
}

export function steeringDraft(userId: string, cid: string, requestId?: string) {
  const rows = steeringDrafts(userId, cid);
  return requestId ? rows.find(row => row.requestId === requestId) : rows[0];
}

function writePointers(userId: string, cid: string, entries: DraftPointer[]): void {
  const file = path.join(topicRoot(userId, cid), 'draft.json');
  if (!entries.length) { writeJsonSync(file, {}); return; }
  const [latest, ...rest] = entries;
  writeJsonSync(file, { version: 2, ...latest, entries: [latest, ...rest] });
}

/** Dismiss exactly one draft. Other windows' unresolved drafts stay intact. */
export function dismissSteeringDraft(userId: string, cid: string, requestId: string): void {
  const entries = pointerEntries(readPointer(userId, cid));
  if (!entries.some(entry => entry.requestId === requestId)) return;
  writePointers(userId, cid, entries.filter(entry => entry.requestId !== requestId));
}

// Personal @ tasks keep the original assistant and space. Never use a group
// roster to authorise a personal turn, or a client-selected actor to route it.
export async function captureSteeringAccess(userId: string, cid: string, actorId: string,
  personal?: PersonalSteerScope, run?: RunRecord) {
  const { createReadInputProof } = await import('../../util/read-input-proof');
  const { getAgentForChatDispatch, isCliAgent, isP3394GatewayAgent } = await import('../agents');
  const proof = createReadInputProof();
  if (personal) {
    const snapshot = run?.input_snapshot;
    if (!run || !snapshot?.direct_delivery || snapshot.personal_bot_owner_id !== personal.assistantId
      || !snapshot.mention_agent_ids.includes(actorId) || snapshot.external_agent_ids.includes(actorId)) return;
    const { readConversationSourceSync } = await import('../chats');
    const { capturePersonalBotCollaborationAccess } = await import('../personal_bot_collaboration');
    const access = await capturePersonalBotCollaborationAccess(userId, cid, run, [actorId]);
    const source = readConversationSourceSync(userId, cid);
    if (!source || source.personal_bot_agent_id !== personal.assistantId
      || (source.space_id ?? null) !== personal.spaceId) return;
    const member = await getAgentForChatDispatch(userId, actorId, proof);
    if (!member || isCliAgent(member) || isP3394GatewayAgent(member)) return;
    return () => { access(); proof.assertCurrent(); };
  }
  if (run?.input_snapshot.personal_bot_owner_id) return;
  // Main BOT groups are not space-backed legacy groups; their roster is the
  // host-maintained main-bot-group.json. The top-level coordinator is
  // 'commander' (not a roster member), and members may also be addressed.
  if ((await import('../main_bot')).isMainBotConversationId(cid)) {
    const { groupProfile, mainBotRoster } = await import('../main_bot');
    if (!await groupProfile(userId, cid)) return;
    const roster = await mainBotRoster(userId, cid);
    if (actorId !== 'commander' && !roster.includes(actorId)) return;
    return () => proof.assertCurrent();
  }
  const { groupCandidates } = await import('./message-routing');
  const member = (await groupCandidates(userId, cid, proof)).find(agent => agent.agent_id === actorId);
  if (!member || isCliAgent(member) || isP3394GatewayAgent(member)) return;
  return () => proof.assertCurrent();
}

/** Turn liveness reconciliation. A `pending` request whose original turn has
 * definitively ended (the persisted run/actor is terminal, or a later turn
 * was dispatched for that actor) can never be drained again; record it as
 * missed so a late drain stays empty and downstream evidence is not blocked
 * forever. A restarted process with an unchanged running record proves
 * nothing and keeps the draft uncertain. A `taken` request is deliberately
 * left untouched: it may have reached the model, so it stays uncertain until
 * a real consumption receipt exists. This never queues work, injects a
 * supplement or confirms one. */
export async function reconcileSteeringReceipts(
  userId: string, cid: string,
  live: (runId: string, turnId: string, requestId: string) => boolean,
): Promise<void> {
  let rows: SteeringReceipt[];
  try { rows = steeringDrafts(userId, cid); } catch { return; }
  if (!rows.some(row => row.state === 'pending')) return;
  const { readRun } = await import('./run_store');
  for (const row of rows) {
    if (row.state !== 'pending') continue;
    let alive: boolean;
    try { alive = live(row.runId, row.turnId, row.requestId) === true; } catch { continue; }
    if (alive) continue;
    let run: RunRecord | undefined;
    try { run = await readRun(userId, cid, row.runId); } catch { continue; }
    if (!run) continue;
    const actor = run.actors.find(candidate => candidate.agent_id === row.actorId);
    const ended = run.status !== 'running' || !actor || actor.terminal !== 'pending'
      || actor.dispatched.at(-1) !== row.turnId;
    if (!ended) continue;
    try {
      steeringReceiptStore(userId, cid, row.actorId).transition({
        runId: row.runId, turnId: row.turnId, requestId: row.requestId, content: row.content,
      }, 'missed');
    } catch { /* Keep the record; a failed write must never guess the outcome. */ }
  }
}

export async function accessSteeringDraft(
  userId: string, cid: string, dismissId: string | undefined, guard: () => void,
  running: (runId: string, turnId: string, requestId: string) => boolean,
  personal?: PersonalSteerScope,
) {
  guard();
  await reconcileSteeringReceipts(userId, cid, running);
  const visible: Array<{ requestId: string; content: string; uncertain: boolean }> = [];
  for (const row of steeringDrafts(userId, cid)) {
    if (row.state !== 'missed' && running(row.runId, row.turnId, row.requestId)) continue;
    const run = await (await import('./run_store')).readRun(userId, cid, row.runId);
    if (personal && !run?.actors.some(actor => actor.agent_id === row.actorId && actor.dispatched.includes(row.turnId))) continue;
    let access: (() => void) | undefined;
    try { access = await captureSteeringAccess(userId, cid, row.actorId, personal, run); } catch { continue; }
    guard();
    if (!access) continue;
    try { access(); } catch { continue; }
    const fresh = steeringDraft(userId, cid, row.requestId);
    if (!fresh || fresh.fingerprint !== row.fingerprint) continue;
    if (dismissId && fresh.requestId === dismissId) {
      dismissSteeringDraft(userId, cid, fresh.requestId);
      return {};
    }
    visible.push({ requestId: fresh.requestId, content: fresh.content, uncertain: fresh.state !== 'missed' });
  }
  guard();
  if (!visible.length) return {};
  return visible.length > 1 ? { draft: visible[0], drafts: visible } : { draft: visible[0] };
}

/** One live worker owns the synchronous drain. The atomic file is one bounded
 * instruction, never the transcript. Unknown outcomes cannot be reinjected. */
export function steeringReceiptStore(userId: string, cid: string, actorId: string) {
  function file(input: GroupSteeringSubmitInput) {
    if (!safeId(input.requestId)) throw new Error('invalid steering request');
    return path.join(directory(userId, cid, input.runId, input.turnId), `${input.requestId}.json`);
  }
  function read(input: GroupSteeringSubmitInput) {
    const location = file(input);
    let row: SteeringReceipt | undefined;
    if (fs.existsSync(location)) {
      row = readJsonSync<SteeringReceipt>(location, { strict: true });
    } else {
      const ref = pointerEntries(readPointer(userId, cid))
        .find(entry => entry.requestId === input.requestId && entry.runId === input.runId && entry.turnId === input.turnId);
      if (!ref) return;
      if (ref.staged?.state !== 'pending' || ref.fingerprint !== ref.staged.fingerprint) {
        throw new Error('missing steering receipt');
      }
      row = ref.staged;
    }
    if (!row || row.fingerprint !== fingerprint({ ...input, cid, actorId }) || fingerprint(row) !== row.fingerprint) {
      throw new Error('conflicting steering receipt');
    }
    return row;
  }
  function transition(input: GroupSteeringSubmitInput, state: SteeringReceipt['state']) {
    const prior = read(input);
    if (state === 'pending' ? prior !== undefined : prior?.state !== (state === 'consumed' ? 'taken' : 'pending')) {
      throw new Error('stale steering receipt');
    }
    const row = { ...input, cid, actorId };
    const digest = fingerprint(row);
    const receipt = { ...row, state, createdAt: prior?.createdAt ?? Date.now(), fingerprint: digest };
    if (state !== 'pending') return writeJsonSync(file(input), receipt);
    const { runId, turnId, requestId } = input;
    const entry: DraftPointer = { runId, turnId, requestId, fingerprint: digest };
    const draftFile = path.join(topicRoot(userId, cid), 'draft.json');
    const previous = pointerEntries(readPointer(userId, cid))
      .filter(row => row.requestId !== requestId)
      .filter(row => {
        try { return Boolean(draftForPointer(userId, cid, row)); } catch { return false; }
      });
    const stagedEntries = [{ ...entry, staged: receipt }, ...previous].slice(0, MAX_STEERING_DRAFTS);
    writeJsonSync(draftFile, { version: 2, ...entry, staged: receipt, entries: stagedEntries });
    writeJsonSync(file(input), receipt);
    writePointers(userId, cid, [{ ...entry }, ...previous].slice(0, MAX_STEERING_DRAFTS));
  }
  return { read, transition };
}

export async function confirmedSupplements(userId: string, cid: string, runId: string, turnId: string, actorId: string) {
  // A source turn can finish (or be closed at boot) without anyone opening
  // its draft again. Reconcile that persisted proof first: a still-running
  // turn is untouched, a definitely ended pending request becomes missed and
  // must not block the dependent step forever. Taken stays fail-closed.
  try { await reconcileSteeringReceipts(userId, cid, () => false); } catch { /* read remains fail closed */ }
  const folder = directory(userId, cid, runId, turnId);
  const refs = pointerEntries(readPointer(userId, cid));
  if (refs.some(ref => ref.runId === runId && ref.turnId === turnId
    && !fs.existsSync(path.join(folder, `${ref.requestId}.json`)))) {
    throw new Error('unconfirmed steering evidence');
  }
  if (!fs.existsSync(folder)) return [];
  const entries = await fs.promises.readdir(folder, { withFileTypes: true });
  const confirmed: SteeringReceipt[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const row = await readJson<SteeringReceipt>(path.join(folder, entry.name), { strict: true });
    if (row.actorId !== actorId || row.cid !== cid || row.turnId !== turnId || row.runId !== runId
      || `${row.requestId}.json` !== entry.name || row.fingerprint !== fingerprint(row)
      || typeof row.content !== 'string' || row.content.length > 4000) throw new Error('unverified steering evidence');
    if (row.state === 'consumed') confirmed.push(row);
    else if (row.state !== 'missed') throw new Error('unconfirmed steering evidence');
  }
  return confirmed.sort((a, b) => a.createdAt - b.createdAt).map(row => row.content);
}

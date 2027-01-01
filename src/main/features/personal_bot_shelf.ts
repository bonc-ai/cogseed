/** Account-scoped navigation membership only. Agent definitions, configuration
 * and execution authority remain in their owning registry. No module path cache. */
import * as fs from 'node:fs';
import { personalBotPositionSchema, type PersonalBotPosition } from '../../shared/personal-bot-directory-contract';
import { userLastPersonalBotFile, userPersonalBotPositionsFile, userPersonalBotShelfFile, userPersonalBotShelfVisibilityFile } from '../paths';
import { fileEditLock } from '../util/locks';
import { readJson, readJsonSync, safeId, writeJson, writeJsonSync } from '../storage';

interface Shelf { version: 1; agentIds: string[] }
interface ShelfVisibility { version: 1; hiddenAgentIds: string[] }

async function readShelfUnlocked(userId: string): Promise<string[]> {
  const raw = await readJson<Partial<Shelf>>(userPersonalBotShelfFile(userId), { strict: true });
  if (!Object.keys(raw).length) return [];
  if (raw.version !== 1 || !Array.isArray(raw.agentIds)) throw new Error('invalid assistant shelf');
  return [...new Set(raw.agentIds.filter((id): id is string => typeof id === 'string' && safeId(id)))];
}

async function writeShelfUnlocked(userId: string, agentIds: string[], guard?: () => void): Promise<void> {
  await writeJson(userPersonalBotShelfFile(userId), { version: 1, agentIds } satisfies Shelf,
    guard && (() => { guard(); return true; }));
}

/** Missing file = nothing hidden. A file that exists but is `{}`, `[]`, null,
 * has a wrong version/shape or an invalid hidden id is an explicit error: the
 * hidden set must never silently collapse to "nothing hidden" (that would
 * resurrect hidden assistants). Legal duplicate ids are de-duplicated. */
async function readVisibilityUnlocked(userId: string): Promise<string[]> {
  const file = userPersonalBotShelfVisibilityFile(userId);
  if (!fs.existsSync(file)) return [];
  const raw = await readJson<unknown>(file, { strict: true });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid assistant shelf visibility');
  const record = raw as { version?: unknown; hiddenAgentIds?: unknown };
  if (record.version !== 1 || !Array.isArray(record.hiddenAgentIds)) throw new Error('invalid assistant shelf visibility');
  const ids: string[] = [];
  for (const id of record.hiddenAgentIds) {
    if (typeof id !== 'string' || !safeId(id)) throw new Error('invalid assistant shelf visibility');
    ids.push(id);
  }
  return [...new Set(ids)];
}

async function writeVisibilityUnlocked(userId: string, hiddenAgentIds: string[]): Promise<void> {
  await writeJson(userPersonalBotShelfVisibilityFile(userId), { version: 1, hiddenAgentIds } satisfies ShelfVisibility);
}

export async function readPersonalBotShelfIds(userId: string): Promise<string[]> {
  if (!safeId(userId)) throw new Error('invalid user id');
  return readShelfUnlocked(userId);
}

export async function readHiddenPersonalBotShelfIds(userId: string): Promise<string[]> {
  if (!safeId(userId)) throw new Error('invalid user id');
  return readVisibilityUnlocked(userId);
}

/** Owning feature validates the Agent before hiding/showing. Hide touches only
 * this navigation projection: agent definition, enabled, conversations,
 * routines, permissions and drafts are untouched. Serialized by the original
 * shelf edit lock together with explicit add (one lock for both files). */
export async function setPersonalBotShelfVisibility(userId: string, agentId: string, hidden: boolean): Promise<void> {
  if (!safeId(userId) || !safeId(agentId)) throw new Error('invalid assistant shelf identity');
  if (typeof hidden !== 'boolean') throw new Error('invalid assistant shelf visibility flag');
  await fileEditLock(userPersonalBotShelfFile(userId)).runExclusive(async () => {
    // Validate both persisted states before any write.
    const current = await readVisibilityUnlocked(userId);
    const ids = new Set(current);
    if (hidden) ids.add(agentId); else ids.delete(agentId);
    const next = [...ids];
    if (next.length === current.length && next.every((id) => current.includes(id))) return;
    await writeVisibilityUnlocked(userId, next);
  });
}

/** Owning feature validates the Agent before marking explicit use. The explicit
 * membership and the hidden flag are written under the same shelf lock, and
 * both are read/validated before either write: a corrupt visibility file can
 * never leave the old shelf half-updated. */
export async function addPersonalBotShelfId(userId: string, agentId: string,
  creation?: { assertCurrent: () => void; alreadyListed: boolean }): Promise<boolean> {
  if (!safeId(userId) || !safeId(agentId)) throw new Error('invalid assistant shelf identity');
  return fileEditLock(userPersonalBotShelfFile(userId)).runExclusive(async () => {
    const ids = await readShelfUnlocked(userId);
    const hidden = await readVisibilityUnlocked(userId);
    // A replay is never an explicit request to undo a hide or removal.
    creation?.assertCurrent();
    if (creation && (hidden.includes(agentId) || (creation.alreadyListed && !ids.includes(agentId)))) return false;
    if (!ids.includes(agentId)) await writeShelfUnlocked(userId, [...ids, agentId], creation?.assertCurrent);
    if (hidden.includes(agentId)) await writeVisibilityUnlocked(userId, hidden.filter((id) => id !== agentId));
    return true;
  });
}

/** Local per-account navigation preference. A missing or damaged preference
 * must not prevent the directory from loading. */
export function readLastPersonalBotId(userId: string): string | undefined {
  if (!safeId(userId)) throw new Error('invalid user id');
  const record = readJsonSync<{ agentId?: unknown } | null>(userLastPersonalBotFile(userId));
  const id = record?.agentId;
  return typeof id === 'string' && safeId(id) ? id : undefined;
}

export function rememberLastPersonalBotId(userId: string, agentId: string): void {
  if (!safeId(userId) || !safeId(agentId)) throw new Error('invalid assistant selection');
  if (readLastPersonalBotId(userId) !== agentId) writeJsonSync(userLastPersonalBotFile(userId), { agentId });
}

/** Keep only IDs, never titles, drafts or authority. Queue reads behind earlier
 * selections so a fast switch away and back sees the last validated write. */
export async function personalBotPosition(userId: string, agentId: string, update?: {
  position: PersonalBotPosition;
  validate: () => Promise<boolean>;
  assertCurrent: () => void;
}): Promise<PersonalBotPosition | undefined> {
  if (!safeId(userId) || !safeId(agentId)) throw new Error('invalid assistant selection');
  const file = userPersonalBotPositionsFile(userId);
  return fileEditLock(file).runExclusive(async () => {
    const positions = await readJson<Record<string, PersonalBotPosition>>(file, { strict: true });
    if (!positions || typeof positions !== 'object' || Array.isArray(positions)) throw new Error('invalid workspace preferences');
    const current = Object.hasOwn(positions, agentId) ? positions[agentId] : undefined;
    const raw = update ? update.position : current;
    if (raw === undefined) return;
    const position = personalBotPositionSchema.parse(raw);
    if (update) {
      update.assertCurrent();
      if (!await update.validate()) return;
      update.assertCurrent();
      if (!current || position.spaceId !== current.spaceId || position.conversationId !== current.conversationId
        || position.previewSpaceId !== current.previewSpaceId || position.allHistory !== current.allHistory) {
        writeJsonSync(file, { ...positions, [agentId]: position });
      }
    }
    return position;
  });
}

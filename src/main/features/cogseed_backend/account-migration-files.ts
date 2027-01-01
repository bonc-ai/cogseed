/**
 * First W08.2 slice: account-scoped, isolated file migration for conversation
 * JSONL files plus the minimal `cloud/chats/_index.json` owned by the original
 * chats reader. No SQL, sync, activation or production path is touched.
 *
 * Global attachments (`cloud/chat_attachments/<cid>/<name>`) join only when the
 * canonical conversation index and files prove a unique non-project/non-space
 * owner. Orphan, project/space-bound, folder and illegal layouts are per-file
 * `pending` records with a reason; import never writes a reason-bearing pending
 * entry, so ownership is never inferred from a directory name.
 *
 * Every public operation validates the complete account scope and the real,
 * authorized source/target roots, then serializes on one account+target lock.
 * A journal is only resumed after its content, scope, entries and paths are
 * validated; source bytes are re-hashed before an exclusive target write.
 */
import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';
import { fileEditLock } from '../../util/locks';
import { safeId, writeJson } from '../../storage';
import { ALLOWED_EXTENSIONS } from '../chat_attachments';
import { inventoryAccountData, type AccountInventoryEntry } from './account-migration-inventory';
import { validatePendingResultDeliveryRecord } from './result-delivery-store';
import { matchesObservationStream, readMigrationObservations, type MigrationObservationStream } from './account-migration-observations';
import { validateExecutionInstance } from '../kstar/execution-contract';
import { validateBotKstarEnvelope } from '../kstar/envelope-store';
import {
  validateKstarEpisodeRecord,
  validateKstarRequirementHistory,
  validateKstarReviewRecord,
} from './legacy-kstar-archive-validators';
import { parseAbilityAssetRecord, parseAbilityAssetVersion } from '../cognition/asset-service';
import { validateRecallRecord } from '../cognition/store';
import { mergeAssetHistory, readAssetHistory } from '../cognition/asset-migration-integrity';
import { MAX_PERSONAL_BOT_RULES } from '../personal_bot_rules';
import { isInstallManifest } from '../marketplace_installs';
import { parseStoredPermissionFile } from '../permissions';
import { validateCogSeedProjectionState } from './group-chat-projection';
import { validateAgentSessionMapping } from './session-store';
import { reviewDecisionLogPath } from '../cognition/review-decision';
import type { KstarEpisodeRecord } from '../kstar/types';
import type {
  AccountMigrationEntry, AccountMigrationJournal, AccountMigrationPhase, AccountMigrationScope,
  AccountMigrationWarning, AccountMigrationSupplement,
} from './account-migration-types';

export class AccountMigrationError extends Error {
  readonly code: string;
  constructor(code: string, message = 'account migration rejected') {
    super(message);
    this.name = 'AccountMigrationError';
    this.code = code;
  }
}

export interface AccountMigrationPreviewOptions {
  scope: AccountMigrationScope;
  authorizedSourceRoot: string;
  authorizedTargetRoot: string;
  reset?: boolean;
  now?: string;
}

export interface ImportAccountMigrationFilesOptions {
  scope: AccountMigrationScope;
  authorizedSourceRoot: string;
  authorizedTargetRoot: string;
  stopAfter?: number;
}

const CONVERSATION_FILE = /^cloud\/chats\/([^/]+)\.jsonl$/;
const JSONL_REL = /^cloud\/chats\/[^/]+\.jsonl$/;
const CONFIG_REL = /^cloud\/config\/preferences\.json$/;
const AGENT_REL = /^cloud\/agents\/[A-Za-z0-9_-]+\/agent\.json$/;
const SPACE_META_REL = /^cloud\/spaces\/[A-Za-z0-9_-]+\.json$/;
const SPACE_MARKER_REL = /^cloud\/spaces\/[^/]+\/\.space-id$/;
const RUNTIME_TASK_REL = /^cloud\/cogseed\/tasks\/[A-Za-z0-9_-]+\.json$/;
const RUNTIME_SESSION_REL = /^cloud\/cogseed\/sessions\/[A-Za-z0-9_-]+\.json$/;
const RUNTIME_EVENTS_REL = /^cloud\/cogseed\/task-events\/[A-Za-z0-9_-]+\.jsonl$/;
const RUNTIME_CLAIM_REL = /^cloud\/cogseed\/requests\/[A-Za-z0-9_-]+\.json$/;
const KSTAR_OBSERVATION_REL = /^cloud\/kstar\/observations\/([A-Za-z0-9_-]+)\.jsonl$/;
const KSTAR_EPISODE_REL = /^cloud\/kstar\/episodes\/([A-Za-z0-9_-]+)\.json$/;
const KSTAR_ENVELOPE_REL = /^cloud\/kstar\/envelopes\/([A-Za-z0-9_-]+)\.json$/;
const KSTAR_REVIEW_REL = /^cloud\/kstar\/reviews\/([A-Za-z0-9_-]+)\.json$/;
const PENDING_RESULT_REL = /^local\/cogseed\/pending-result-deliveries\/(cogseed-exec-[A-Za-z0-9_-]+)\.json$/;
const SPACE_CHAT_INDEX_REL = /^cloud\/spaces\/[^/]+\/chats\/_index\.json$/;
const SPACE_CHAT_FILE_REL = /^cloud\/spaces\/[^/]+\/chats\/[A-Za-z0-9_-]+\.jsonl$/;
const PROJECT_META_REL = /^cloud\/projects\/[A-Za-z0-9_-]+\/project\.json$/;
const PROJECT_CHAT_INDEX_REL = /^cloud\/projects\/[A-Za-z0-9_-]+\/chats\/_index\.json$/;
const PROJECT_CHAT_FILE_REL = /^cloud\/projects\/([A-Za-z0-9_-]+)\/chats\/([A-Za-z0-9_-]+)\.jsonl$/;
const PROJECT_ATTACHMENT_REL = /^cloud\/projects\/([A-Za-z0-9_-]+)\/chat_attachments\/([^/]+)\/([^/]+)$/;
const SPACE_ATTACHMENT_REL = /^cloud\/spaces\/([^/]+)\/chat_attachments\/([^/]+)\/([^/]+)$/;
const ROUTINE_CONFIG_REL = /^cloud\/auto_tasks\/(at_[0-9a-f]{8})\/config\.json$/;
const ROUTINE_LEDGER_REL = /^local\/personal_bot\/routine-runs\.jsonl$/;
const COGNITION_STORE_REL = /^cloud\/cognition\/cognition-store\.json$/;
const PERSONAL_ONTOLOGY_REL = /^cloud\/cognition\/personal-ontology\.json$/;
const ROUTING_RULES_REL = /^cloud\/cognition\/routing-rules\.json$/;
const COGNITION_VERSION_REL = /^cloud\/cognition\/cognition-versions\/([A-Za-z0-9_-]+)\.jsonl$/;
const ABILITY_ASSET_REL = /^cloud\/recall\/records\/ability-assets\/([A-Za-z0-9_-]+)\.json$/;
const ABILITY_VERSION_REL = /^cloud\/recall\/jsonl\/ability-asset-versions\/([A-Za-z0-9_-]+)\.jsonl$/;
const LIBRARY_ROOT_PREFIX = 'cloud/contexts/';
const LIBRARY_METADATA_REL = 'cloud/contexts/.kb/lib-meta.json';
const MARKETPLACE_INSTALLS_REL = 'cloud/marketplace/installs.json';
const MARKETPLACE_SEED_REL = 'cloud/marketplace/.default-seeded.json';
const PERMISSIONS_REL = 'cloud/config/permissions.json';
const LEGACY_CONVERSATION_SESSION_REL = /^cloud\/sessions\/(gconv-([A-Za-z0-9_-]+))(\.jsonl(?:\.context\.json)?|\.tool-results\/[A-Za-z0-9._-]+\.txt)$/;
const DEFAULT_AGENT_META_REL = /^cloud\/agents\/_default\/meta\/(COMPETENCE|LEARNING_STRATEGIES)\.md$/;
const LEGACY_RECALL_LEDGER_REL = /^cloud\/recall\/jsonl\/(ability-asset-audit|asset-usage-receipts|injection-receipts|usage-records)\/([A-Za-z0-9_-]+)\.jsonl$/;
const LEGACY_REVIEW_DECISION_REL = /^cloud\/cogseed\/review-decisions\/([A-Za-z0-9._-]+)\.jsonl$/;
const RUNTIME_PROJECTION_REL = /^cloud\/cogseed\/task-events\/_projections\/([A-Za-z0-9_-]+)\.json$/;
const RUNTIME_AGENT_MAPPING_REL = /^cloud\/cogseed\/sessions\/_agent_map\/([A-Za-z0-9_-]+)\.json$/;
const KSTAR_REQUIREMENT_HISTORY_REL = /^cloud\/kstar\/(tasks|requirements|task-states)\/([A-Za-z0-9_-]+)\.json$/;
const KSTAR_EXTRACTION_HISTORY_REL = /^cloud\/kstar\/extraction-runs\/(ksx-([A-Za-z0-9_-]+))\.json$/;
const LEGACY_RECALL_RECORD_REL = /^cloud\/recall\/records\/(candidates|captures|projections|views|transfer-proofs|reuse-proofs|world-model-forecasts|world-model-snapshots|asset-handoff-receipts|effectiveness-proofs|teaching-signals|tree|capture-settings)\/([A-Za-z0-9_-]+)\.json$/;
const SPACE_LIBRARY_REL = /^cloud\/spaces\/([^/]+)\/contexts\/(.+)$/;
const DISCOVER_SUBSCRIPTIONS_REL = 'cloud/discover/subscriptions.json';
const DISCOVER_FEISHU_REL = 'cloud/discover/feishu-wiki-imports.json';
const LIBRARY_TEXT_EXTS: ReadonlySet<string> = new Set([
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log',
  '.html', '.htm', '.xml', '.toml', '.ini', '.conf',
  '.py', '.pyi', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs',
  '.sh', '.bash', '.zsh', '.ps1', '.cmd', '.bat', '.rb', '.go', '.rs', '.java', '.kt',
  '.c', '.cpp', '.cc', '.h', '.hpp', '.css', '.scss', '.less',
  '.sql', '.graphql', '.gql',
]);
const PERSONAL_LIBRARY_EXTS: ReadonlySet<string> = new Set([
  ...LIBRARY_TEXT_EXTS,
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
]);
const SPACE_LIBRARY_EXTS: ReadonlySet<string> = new Set([
  ...LIBRARY_TEXT_EXTS,
  '.pdf', '.docx', '.docm', '.xlsx', '.xlsm', '.pptx', '.pptm',
  '.png', '.jpg', '.jpeg', '.webp', '.gif',
  '.mp4', '.webm', '.mov', '.m4v', '.ogv',
]);
const LIBRARY_MAX_BASENAME_WEIGHT = 100;
const SPACE_LIBRARY_MAX_NAME_LENGTH = 200;
const SHELF_REL = /^cloud\/personal_bot\/assistant-shelf\.json$/;
const SHELF_VISIBILITY_REL = /^cloud\/personal_bot\/assistant-shelf-visibility\.json$/;
const PERSONAL_BOT_RULES_REL = /^cloud\/personal_bot\/rules\/([A-Za-z0-9_-]+)\.json$/;
/** One direct global attachment: `cloud/chat_attachments/<cid>/<name>`. Folder
 * snapshots and draft pools are separate layouts, not files of this kind. */
const ATTACHMENT_FILE_REL = /^cloud\/chat_attachments\/([^/]+)\/([^/]+)$/;
const MAX_ATTACHMENT_NAME_LENGTH = 200;
/** Largest existing per-kind upload cap (`chat_attachments.ts`: video/archive
 * 200MB). Attachment bytes are hashed/copied while streaming, so the generic
 * 8MB inventory hash cap would otherwise reject ordinary legacy videos. */
const MAX_ATTACHMENT_HASH_BYTES = 200 * 1024 * 1024;
const GLOBAL_CONVERSATION_SCOPE = JSON.stringify([null, null]);
const SHA256 = /^[a-f0-9]{64}$/;
const PHASES = new Set<AccountMigrationPhase>(['preview', 'validate', 'transform', 'write', 'verify']);
const ENTRY_STATUSES = new Set(['pending', 'written', 'skipped', 'conflict', 'failed']);

function assertSingleSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || /[/\\\0]/.test(value)) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', `invalid ${label}`);
  }
  return value;
}

function assertScopeShape(scope: AccountMigrationScope): void {
  assertSingleSegment(scope.userId, 'user id');
  // Journal file name rule: one safe segment, no separators/dots traversal.
  if (!/^[A-Za-z0-9_-]+$/.test(scope.migrationId || '')) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', 'invalid migration id');
  }
  if (typeof scope.sourceGeneration !== 'string' || !scope.sourceGeneration.trim() || scope.sourceGeneration.length > 200) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', 'invalid source generation');
  }
  if (!Number.isInteger(scope.targetSchemaVersion) || scope.targetSchemaVersion < 1) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', 'invalid target schema version');
  }
  if (!path.isAbsolute(scope.sourceRoot) || !path.isAbsolute(scope.targetRoot)) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', 'roots must be absolute');
  }
}

function within(root: string, candidate: string): boolean {
  const rel = path.relative(root, candidate);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function attachmentFileIdentity(relPath: string): { cid: string; name: string } | null {
  const match = ATTACHMENT_FILE_REL.exec(relPath);
  return match ? { cid: match[1], name: match[2] } : null;
}

function projectChatFileIdentity(relPath: string): { pid: string; cid: string } | null {
  const match = PROJECT_CHAT_FILE_REL.exec(relPath);
  return match ? { pid: match[1], cid: match[2] } : null;
}

function projectAttachmentIdentity(relPath: string): { pid: string; cid: string; name: string } | null {
  const match = PROJECT_ATTACHMENT_REL.exec(relPath);
  return match ? { pid: match[1], cid: match[2], name: match[3] } : null;
}

function spaceAttachmentIdentity(relPath: string): { dir: string; cid: string; name: string } | null {
  const match = SPACE_ATTACHMENT_REL.exec(relPath);
  return match ? { dir: match[1], cid: match[2], name: match[3] } : null;
}

function globalAttachmentRel(cid: string, name: string): string {
  return `cloud/chat_attachments/${cid}/${name}`;
}

function projectAttachmentRel(pid: string, cid: string, name: string): string {
  return `cloud/projects/${pid}/chat_attachments/${cid}/${name}`;
}

interface AttachmentPlan {
  owner: 'global' | 'space' | 'project';
  ownerId?: string;
  targetRelPath: string;
  failure: string | null;
}

function attachmentOwnerOf(entry: AccountMigrationEntry): 'global' | 'space' | 'project' {
  return entry.attachmentOwner ?? 'global';
}

/** Mirror `chat_attachments.safeCid` + `safeAttachmentName` for the global
 * per-cid pool. Anything the original upload/resolve path would not accept is
 * a deferred record, never a target file. */
function attachmentPathReason(cid: string, name: string): string | null {
  if (!cid || cid === '.' || cid === '..' || cid.includes('\\') || cid.includes('\0')) {
    return 'attachment-path-unverified';
  }
  if (name !== name.trim() || !name || name === '.' || name === '..'
    || name.startsWith('.') || name.length > MAX_ATTACHMENT_NAME_LENGTH
    || name.includes('\\') || name.includes('\0')) {
    return 'attachment-name-unverified';
  }
  const ext = path.posix.extname(name).toLowerCase();
  if (!ALLOWED_EXTENSIONS.has(ext)) return 'attachment-name-unverified';
  return null;
}

/** Deferred attachment records may describe nested/folder layouts, project or
 * space pools that are not migrated yet. They are never written, but the
 * journal still rejects arbitrary relative paths before an operator sees them. */
function safeDeferredAttachmentRel(relPath: string): boolean {
  const prefixes = ['cloud/chat_attachments/', 'cloud/spaces/', 'cloud/projects/', 'cloud/contexts/'];
  if (!prefixes.some(prefix => relPath.startsWith(prefix))) return false;
  return relPath.split('/').every(segment => Boolean(segment) && segment !== '.' && segment !== '..'
    && !segment.includes('\\') && !segment.includes('\0'));
}

function attachmentEntryPathIsValid(entry: AccountMigrationEntry): boolean {
  if (typeof entry.sourceRelPath !== 'string' || typeof entry.targetRelPath !== 'string') return false;
  if (entry.status === 'pending' && entry.reason) {
    return entry.targetRelPath === entry.sourceRelPath && safeDeferredAttachmentRel(entry.sourceRelPath);
  }
  const owner = attachmentOwnerOf(entry);
  const global = attachmentFileIdentity(entry.sourceRelPath);
  const project = projectAttachmentIdentity(entry.sourceRelPath);
  const space = spaceAttachmentIdentity(entry.sourceRelPath);
  const identity = global ?? (project ? { cid: project.cid, name: project.name } : space ? { cid: space.cid, name: space.name } : null);
  if (!identity || attachmentPathReason(identity.cid, identity.name) !== null) return false;
  if (entry.sourceIdHint !== `${identity.cid}/${identity.name}` || entry.scopeKey !== identity.cid) return false;
  if (owner === 'global') {
    return !entry.attachmentOwnerId && Boolean(global) && entry.targetRelPath === entry.sourceRelPath;
  }
  if (!entry.attachmentOwnerId || !safeId(entry.attachmentOwnerId)) return false;
  if (owner === 'space') {
    return Boolean(global || space)
      && entry.targetRelPath === globalAttachmentRel(identity.cid, identity.name);
  }
  return Boolean(global || (project && project.pid === entry.attachmentOwnerId))
    && entry.targetRelPath === projectAttachmentRel(entry.attachmentOwnerId, identity.cid, identity.name);
}

/** Parent proof depends on the confirmed owner: global conversation, the exact
 * space conversation, or the exact project conversation. */
const DOUBLE_WIDTH_CHAR = /[㐀-鿿가-힯぀-ゟ゠-ヿ]/;
function libraryNameWeight(value: string): number {
  let weight = 0;
  for (const ch of value) weight += DOUBLE_WIDTH_CHAR.test(ch) ? 2 : 1;
  return weight;
}

/** Derived/hidden library entries are rebuilt by their owner, never copied:
 * `.kb`, `.personal_ontology_groups`, other dot paths, and any `_INDEX.md`. */
function isDerivedLibraryRel(relPath: string): boolean {
  if (path.posix.basename(relPath) === '_INDEX.md') return true;
  return relPath.split('/').some(segment => segment.startsWith('.'));
}

function libraryPathFailure(relPath: string, space: boolean): string | null {
  if (typeof relPath !== 'string' || !relPath || relPath.startsWith('/') || path.isAbsolute(relPath)) {
    return space ? 'space-library-path-unverified' : 'library-path-unverified';
  }
  const segments = relPath.split('/');
  if (segments.some(segment => !segment || segment === '.' || segment === '..'
    || segment.startsWith('.') || segment.includes('\\') || segment.includes('\0'))) {
    return space ? 'space-library-path-unverified' : 'library-path-unverified';
  }
  const name = segments[segments.length - 1];
  if (name === '_INDEX.md') return 'library-derived-index';
  if (space) {
    if (name.length > SPACE_LIBRARY_MAX_NAME_LENGTH || !SPACE_LIBRARY_EXTS.has(path.posix.extname(name).toLowerCase())) {
      return 'unsupported-space-library-format';
    }
  } else if (libraryNameWeight(name) > LIBRARY_MAX_BASENAME_WEIGHT
    || !PERSONAL_LIBRARY_EXTS.has(path.posix.extname(name).toLowerCase())) {
    return 'unsupported-library-format';
  }
  return null;
}

function personalLibraryRel(relPath: string): string | null {
  return relPath.startsWith(LIBRARY_ROOT_PREFIX) ? relPath.slice(LIBRARY_ROOT_PREFIX.length) : null;
}

function spaceLibraryIdentity(relPath: string): { dir: string; rel: string } | null {
  const match = SPACE_LIBRARY_REL.exec(relPath);
  return match ? { dir: match[1], rel: match[2] } : null;
}

function libraryEntryPathIsValid(entry: AccountMigrationEntry): boolean {
  if (typeof entry.sourceRelPath !== 'string' || typeof entry.targetRelPath !== 'string') return false;
  if (entry.targetRelPath !== entry.sourceRelPath) return false;
  if (entry.status === 'pending' && entry.reason) {
    return safeDeferredAttachmentRel(entry.sourceRelPath);
  }
  if (entry.objectKind === 'library_file') {
    const rel = personalLibraryRel(entry.sourceRelPath);
    return rel !== null && entry.scopeKey === 'library' && entry.sourceIdHint === rel
      && libraryPathFailure(rel, false) === null;
  }
  if (entry.objectKind === 'space_library_file') {
    const identity = spaceLibraryIdentity(entry.sourceRelPath);
    return Boolean(identity) && entry.sourceIdHint === `${entry.scopeKey}/${identity!.rel}`
      && libraryPathFailure(identity!.rel, true) === null;
  }
  return entry.targetRelPath === entry.sourceRelPath
    && (entry.sourceRelPath === DISCOVER_SUBSCRIPTIONS_REL || entry.sourceRelPath === DISCOVER_FEISHU_REL);
}

function attachmentParentEntry(entry: AccountMigrationEntry, entries: AccountMigrationEntry[]): AccountMigrationEntry | null {
  const owner = attachmentOwnerOf(entry);
  if (owner === 'space') {
    return entries.find(row => row.objectKind === 'space_conversation_file'
      && row.scopeKey === entry.attachmentOwnerId && row.sourceIdHint === entry.scopeKey) ?? null;
  }
  if (owner === 'project') {
    return entries.find(row => row.objectKind === 'project_conversation_file'
      && row.scopeKey === entry.attachmentOwnerId && row.sourceIdHint === entry.scopeKey) ?? null;
  }
  return entries.find(row => row.objectKind === 'conversation_file'
    && row.sourceIdHint === entry.scopeKey && row.scopeKey === GLOBAL_CONVERSATION_SCOPE) ?? null;
}

function validRoutineTime(hour: unknown, minute: unknown): boolean {
  return Number.isInteger(hour) && Number(hour) >= 0 && Number(hour) <= 23
    && Number.isInteger(minute) && Number(minute) >= 0 && Number(minute) <= 59;
}

/** Conservative shape check mirroring `auto_tasks._isValidTaskShape` for the
 * bytes we copy. Routine semantics remain the owner's; migration never calls
 * the scheduler or reconciliation writers. */
function routineConfigFailure(taskId: string, raw: unknown): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'damaged-routine-config';
  const task = raw as Record<string, unknown>;
  if (task.id !== taskId) return 'routine-id-mismatch';
  if (typeof task.content !== 'string' || typeof task.enabled !== 'boolean') return 'damaged-routine-config';
  if (task.project_id !== undefined && task.project_id !== null) return 'routine-project-unverified';
  const schedule = task.schedule as Record<string, unknown> | undefined;
  if (!schedule || typeof schedule !== 'object') return 'damaged-routine-config';
  if (schedule.type === 'one_time') {
    if (typeof schedule.at !== 'string' || !Number.isFinite(Date.parse(schedule.at))) return 'damaged-routine-config';
  } else if (schedule.type === 'daily') {
    if (!validRoutineTime(schedule.hour, schedule.minute)) return 'damaged-routine-config';
  } else if (schedule.type === 'weekly') {
    if (!validRoutineTime(schedule.hour, schedule.minute)
      || !Number.isInteger(schedule.weekday) || Number(schedule.weekday) < 0 || Number(schedule.weekday) > 6) {
      return 'damaged-routine-config';
    }
  } else if (schedule.type === 'monthly') {
    if (!validRoutineTime(schedule.hour, schedule.minute)
      || !Number.isInteger(schedule.day) || Number(schedule.day) < 1 || Number(schedule.day) > 31) {
      return 'damaged-routine-config';
    }
  } else return 'damaged-routine-config';
  if (task.attachments !== undefined && (!Array.isArray(task.attachments)
    || task.attachments.some(name => typeof name !== 'string' || !name))) return 'damaged-routine-config';
  if (task.message_parts !== undefined) {
    if (!Array.isArray(task.message_parts) || !task.message_parts.length) return 'damaged-routine-config';
    for (const part of task.message_parts) {
      if (!part || typeof part !== 'object' || Array.isArray(part)) return 'damaged-routine-config';
      const row = part as Record<string, unknown>;
      if (row.type === 'text') {
        if (typeof row.text !== 'string' || !row.text) return 'damaged-routine-config';
      } else if (row.type === 'use') {
        if ((row.kind !== 'skill' && row.kind !== 'connector')
          || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string' || !row.name) {
          return 'damaged-routine-config';
        }
      } else return 'damaged-routine-config';
    }
  }
  return null;
}

function routineLedgerRowValid(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const row = raw as Record<string, unknown>;
  if (typeof row.routineId !== 'string' || !safeId(row.routineId)) return false;
  if (row.schemaVersion === 1) {
    return typeof row.plannedAtUtc === 'string' && Number.isFinite(Date.parse(row.plannedAtUtc))
      && ['normal_schedule', 'resume_catchup', 'manual_trial', 'manual_replay'].includes(String(row.source))
      && ['reserved', 'dispatched', 'completed', 'failed', 'awaiting_reconciliation', 'skipped', 'blocked', 'cancelled'].includes(String(row.status))
      && typeof row.recordedAt === 'string';
  }
  if (row.schemaVersion === 2) {
    return typeof row.runKey === 'string' && Boolean(row.runKey)
      && typeof row.submitRequestId === 'string' && safeId(row.submitRequestId)
      && typeof row.intendedConversationId === 'string' && safeId(row.intendedConversationId)
      && typeof row.configFingerprint === 'string' && /^[a-f0-9]{64}$/.test(row.configFingerprint)
      && Number.isSafeInteger(row.generation) && Number(row.generation) > 0
      && Number.isSafeInteger(row.revision) && Number(row.revision) > 0
      && Boolean(row.trigger) && typeof row.trigger === 'object' && !Array.isArray(row.trigger)
      && ['normal_schedule', 'resume_catchup', 'manual_trial', 'manual_replay'].includes(String(row.source))
      && ['waiting_decision', 'reserved', 'creating_conversation', 'conversation_bound', 'submitting',
        'dispatched', 'awaiting_reconciliation', 'skipped', 'blocked', 'completed', 'failed', 'cancelled'].includes(String(row.phase))
      && typeof row.recordedAt === 'string' && Number.isFinite(Date.parse(row.recordedAt));
  }
  return false;
}

function cognitionStoreFailure(raw: unknown, uid: string): string | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'damaged-cognition-store';
  const store = raw as Record<string, unknown>;
  if (store.schemaVersion !== 1 || !store.objects || typeof store.objects !== 'object' || Array.isArray(store.objects)) {
    return 'damaged-cognition-store';
  }
  for (const [id, value] of Object.entries(store.objects as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return 'damaged-cognition-store';
    const object = value as Record<string, unknown>;
    if (object.id !== id || !['assertion', 'rule', 'bundle'].includes(String(object.kind))) return 'cognition-object-mismatch';
    if (!['active', 'paused', 'archived', 'deleted'].includes(String(object.status ?? 'active'))) {
      return 'cognition-object-mismatch';
    }
  }
  if (store.homes !== undefined && !Array.isArray(store.homes)) return 'damaged-cognition-store';
  const ontology = store.ontology as Record<string, unknown> | undefined;
  if (ontology && typeof ontology === 'object' && typeof ontology.ownerId === 'string' && ontology.ownerId !== uid) {
    return 'cognition-owner-mismatch';
  }
  const compatibility = store.compatibility as Record<string, unknown> | undefined;
  if (compatibility !== undefined) {
    if (!compatibility || typeof compatibility !== 'object' || Array.isArray(compatibility)) return 'damaged-cognition-store';
    if (compatibility.mode === 'mirror') return 'cognition-mirror-store-unpaired';
    if (compatibility.mode !== 'unified') return 'damaged-cognition-store';
    const records = compatibility.records as Record<string, unknown> | undefined;
    for (const collection of ['ability-assets', 'candidates'] as const) {
      const rows = records?.[collection];
      if (rows === undefined) continue;
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) return 'damaged-cognition-store';
      for (const [id, value] of Object.entries(rows as Record<string, unknown>)) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return 'damaged-cognition-store';
        const record = value as Record<string, unknown>;
        if (typeof record.ownerId === 'string' && record.ownerId !== uid) return 'cognition-owner-mismatch';
        if (typeof record.id === 'string' && record.id !== id) return 'cognition-object-mismatch';
      }
    }
    const po = compatibility.po as Record<string, unknown> | undefined;
    if (po !== undefined && (!po || typeof po !== 'object' || Array.isArray(po)
      || !Array.isArray(po.groups) || !Array.isArray(po.trash))) return 'damaged-cognition-store';
  }
  return null;
}

function cognitionVersionFailure(text: string): string | null {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const raw = JSON.parse(line) as Record<string, unknown>;
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return 'damaged-cognition-version';
      if (!Number.isInteger(raw.version) || Number(raw.version) < 1
        || typeof raw.deltaId !== 'string' || !raw.deltaId
        || typeof raw.at !== 'string' || !raw.at
        || typeof raw.op !== 'string' || !raw.op) return 'damaged-cognition-version';
    } catch { return 'damaged-cognition-version'; }
  }
  return null;
}

function journalPath(scope: AccountMigrationScope): string {
  assertScopeShape(scope);
  return path.join(path.resolve(scope.targetRoot), '.cogseed-migration', `${scope.migrationId}.json`);
}

export function accountMigrationJournalPath(scope: AccountMigrationScope): string {
  return journalPath(scope);
}

async function existingParent(target: string): Promise<string> {
  let current = target;
  for (;;) {
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
      if (!stat.isDirectory()) throw new AccountMigrationError('E_MIGRATION_TARGET_NOT_DIRECTORY');
      return current;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw new AccountMigrationError('E_MIGRATION_TARGET_UNAVAILABLE');
      current = parent;
    }
  }
}

interface PreparedRoots { userId: string; sourceRoot: string; targetRoot: string; lockKey: string; }

async function prepareRoots(scope: AccountMigrationScope, authorizedSourceRoot: string, authorizedTargetRoot: string): Promise<PreparedRoots> {
  assertScopeShape(scope);
  if (!path.isAbsolute(authorizedSourceRoot) || !path.isAbsolute(authorizedTargetRoot)) {
    throw new AccountMigrationError('E_MIGRATION_SCOPE_INVALID', 'authorized roots must be absolute');
  }
  const sourceRoot = path.resolve(scope.sourceRoot);
  const targetRoot = path.resolve(scope.targetRoot);
  const authorizedSource = path.resolve(authorizedSourceRoot);
  const authorizedTarget = path.resolve(authorizedTargetRoot);
  let sourceStat;
  try { sourceStat = await fsp.lstat(sourceRoot); }
  catch { throw new AccountMigrationError('E_MIGRATION_SOURCE_UNAVAILABLE'); }
  if (sourceStat.isSymbolicLink() || !sourceStat.isDirectory()) throw new AccountMigrationError('E_MIGRATION_SOURCE_ALIAS');
  const sourceReal = await fsp.realpath(sourceRoot);
  const authorizedSourceReal = await fsp.realpath(authorizedSource);
  if (!within(authorizedSourceReal, sourceReal)) throw new AccountMigrationError('E_MIGRATION_SOURCE_OUTSIDE_AUTHORIZED');
  let authorizedTargetStat;
  try { authorizedTargetStat = await fsp.lstat(authorizedTarget); }
  catch { throw new AccountMigrationError('E_MIGRATION_TARGET_UNAUTHORIZED'); }
  if (authorizedTargetStat.isSymbolicLink() || !authorizedTargetStat.isDirectory()) {
    throw new AccountMigrationError('E_MIGRATION_TARGET_UNAUTHORIZED');
  }
  const authorizedTargetReal = await fsp.realpath(authorizedTarget);
  const parent = await existingParent(targetRoot);
  const targetReal = path.resolve(await fsp.realpath(parent), path.relative(parent, targetRoot));
  if (!within(authorizedTargetReal, targetReal)) throw new AccountMigrationError('E_MIGRATION_TARGET_OUTSIDE_AUTHORIZED');
  if (sourceReal === targetReal || within(sourceReal, targetReal) || within(targetReal, sourceReal)) {
    throw new AccountMigrationError('E_MIGRATION_TARGET_NOT_ISOLATED');
  }
  return { userId: scope.userId, sourceRoot: sourceReal, targetRoot: targetReal, lockKey: `account-migration:${targetReal}:${scope.userId}` };
}

async function withMigrationLock<T>(roots: PreparedRoots, operation: () => Promise<T>): Promise<T> {
  return fileEditLock(roots.lockKey).runExclusive(operation);
}

function supplementIdentity(relPath: string): { kind: AccountMigrationSupplement; id: string; scope: string } | undefined {
  if (relPath === LIBRARY_METADATA_REL) return { kind: 'library_metadata', id: 'lib-meta', scope: 'library' };
  if (relPath === MARKETPLACE_INSTALLS_REL) return { kind: 'marketplace_installs', id: 'installs', scope: 'marketplace' };
  if (relPath === MARKETPLACE_SEED_REL) return { kind: 'marketplace_seed_marker', id: 'default-seeded', scope: 'marketplace' };
  if (relPath === PERMISSIONS_REL) return { kind: 'account_permissions', id: 'permissions', scope: 'account' };
  const session = LEGACY_CONVERSATION_SESSION_REL.exec(relPath);
  if (session) return { kind: 'legacy_conversation_session', id: session[1], scope: session[2] };
  const meta = DEFAULT_AGENT_META_REL.exec(relPath);
  if (meta) return { kind: 'default_agent_meta', id: meta[1], scope: '_default' };
  const ledger = LEGACY_RECALL_LEDGER_REL.exec(relPath);
  if (ledger && (ledger[1] === 'ability-asset-audit' || ledger[2] === 'events')) {
    return { kind: 'legacy_recall_ledger', id: ledger[2], scope: ledger[1] };
  }
  const decisions = LEGACY_REVIEW_DECISION_REL.exec(relPath);
  if (decisions) return { kind: 'legacy_review_decisions', id: decisions[1], scope: 'review-decisions' };
  const projection = RUNTIME_PROJECTION_REL.exec(relPath);
  if (projection) return { kind: 'runtime_task_projection', id: projection[1], scope: 'task-projections' };
  const mapping = RUNTIME_AGENT_MAPPING_REL.exec(relPath);
  if (mapping) return { kind: 'runtime_agent_session_mapping', id: mapping[1], scope: 'agent-session-mapping' };
  const recall = LEGACY_RECALL_RECORD_REL.exec(relPath);
  if (recall) return { kind: 'legacy_recall_record', id: recall[2], scope: recall[1] };
  const kstar = KSTAR_REQUIREMENT_HISTORY_REL.exec(relPath);
  if (kstar) return { kind: 'kstar_requirement_history', id: kstar[2], scope: kstar[1] };
  const extraction = KSTAR_EXTRACTION_HISTORY_REL.exec(relPath);
  if (extraction) return { kind: 'kstar_extraction_history', id: extraction[1], scope: extraction[2] };
  return undefined;
}

function metadataLibraries(raw: unknown): string[] {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid library metadata map');
  return Object.entries(raw).map(([name, value]) => {
    if (!name || name.startsWith('.') || /[\\/:\x00-\x1f]/.test(name)
      || !value || typeof value !== 'object' || Array.isArray(value)
      || (value.description !== undefined && typeof value.description !== 'string')
      || (value.cover !== undefined && typeof value.cover !== 'string')) {
      throw new Error('invalid library metadata record');
    }
    return name;
  });
}

async function verifiedMetadataLibraries(root: string, raw: unknown): Promise<string[]> {
  const names = metadataLibraries(raw);
  const directories: string[] = [];
  for (const name of names) {
    const directory = path.join(root, LIBRARY_ROOT_PREFIX, name);
    let stat;
    try { stat = await fsp.lstat(directory); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    await assertNoSymlinkComponents(root, directory);
    if (!stat.isDirectory()) throw new Error('metadata library is not a directory');
    directories.push(name);
  }
  return directories;
}

async function validateSupplement(
  userId: string, sourceRoot: string, entry: AccountMigrationEntry, bytes: Buffer,
): Promise<string[]> {
  const raw = bytes.toString('utf8');
  if (entry.objectKind === 'default_agent_meta') {
    new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return [];
  }
  if (entry.objectKind === 'legacy_recall_ledger' || entry.objectKind === 'legacy_review_decisions') {
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line) as Record<string, unknown>;
      if (entry.objectKind === 'legacy_recall_ledger') {
        if (typeof row.id !== 'string') throw new Error('invalid recall ledger id');
        validateRecallRecord(userId, row.id, row);
        if (entry.scopeKey === 'ability-asset-audit' && row.assetId !== entry.sourceIdHint) {
          throw new Error('recall audit asset mismatch');
        }
      } else if (typeof row.target_ref !== 'string' || typeof row.decision_id !== 'string'
        || !/^rd_[A-Za-z0-9_-]{8,64}$/.test(row.decision_id) || typeof row.timestamp !== 'string'
        || path.basename(reviewDecisionLogPath(userId, row.target_ref)) !== `${entry.sourceIdHint}.jsonl`) {
        throw new Error('invalid review decision log');
      }
    }
    return [];
  }
  if (entry.objectKind === 'legacy_conversation_session') {
    if (entry.sourceRelPath.endsWith('.jsonl')) {
      for (const line of raw.split('\n')) {
        if (!line.trim()) continue;
        const row: unknown = JSON.parse(line);
        if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('invalid session row');
      }
    } else if (entry.sourceRelPath.endsWith('.context.json')) {
      const context: { version?: unknown } | null = JSON.parse(raw);
      if (!context || !Number.isInteger(context.version)) throw new Error('invalid session context');
    }
    return [];
  }
  if (entry.objectKind === 'account_permissions') {
    if (!parseStoredPermissionFile(raw)) throw new Error('invalid account permissions');
    return [];
  }
  const value: unknown = JSON.parse(raw);
  if (entry.objectKind === 'library_metadata') return verifiedMetadataLibraries(sourceRoot, value);
  if (entry.objectKind === 'marketplace_installs' && !isInstallManifest(value)) throw new Error('invalid install manifest');
  if (entry.objectKind === 'marketplace_seed_marker') {
    const marker = value as { seeded_at?: unknown; checked_at?: unknown; agent_ids?: unknown; skill_ids?: unknown } | null;
    if (!marker || !Number.isFinite(marker.seeded_at) || (marker.checked_at !== undefined && !Number.isFinite(marker.checked_at))
      || ![marker.agent_ids, marker.skill_ids].every(ids =>
        ids === undefined || (Array.isArray(ids) && ids.every(id => typeof id === 'string' && safeId(id))))) {
      throw new Error('invalid default install marker');
    }
  }
  if (entry.objectKind === 'legacy_recall_record') validateRecallRecord(userId, entry.sourceIdHint, value);
  if (entry.objectKind === 'runtime_task_projection') validateCogSeedProjectionState(userId, entry.sourceIdHint, value);
  if (entry.objectKind === 'runtime_agent_session_mapping') validateRuntimeAgentMapping(userId, entry, value);
  if (entry.objectKind === 'kstar_requirement_history') {
    validateKstarHistoryEntry(userId, entry, value);
  }
  if (entry.objectKind === 'kstar_extraction_history') {
    const extraction = value as Record<string, unknown> | null;
    if (!extraction || extraction.schemaVersion !== 1 || extraction.ownerId !== userId
      || extraction.id !== entry.sourceIdHint || extraction.episodeId !== entry.scopeKey
      || extraction.reviewId !== `ksr-${entry.scopeKey}`
      || !['created', 'partial', 'degraded', 'failed'].includes(String(extraction.status))
      || !Array.isArray(extraction.candidateIds) || extraction.candidateIds.some(id => !safeId(id))) {
      throw new Error('invalid KSTAR extraction history');
    }
  }
  return [];
}

function validateRuntimeAgentMapping(userId: string, entry: AccountMigrationEntry, value: unknown) {
  const tuple: unknown = JSON.parse(Buffer.from(entry.sourceIdHint, 'base64url').toString('utf8'));
  if (!Array.isArray(tuple) || tuple.length !== 2 || tuple.some(id => typeof id !== 'string' || !safeId(id))
    || Buffer.from(JSON.stringify(tuple), 'utf8').toString('base64url') !== entry.sourceIdHint) {
    throw new Error('invalid runtime session mapping key');
  }
  return validateAgentSessionMapping(userId, tuple[0], tuple[1], value);
}

function validateKstarHistoryEntry(userId: string, entry: AccountMigrationEntry, value: unknown) {
  const collection = entry.scopeKey;
  if (collection !== 'tasks' && collection !== 'requirements' && collection !== 'task-states') {
    throw new Error('invalid kstar history collection');
  }
  return validateKstarRequirementHistory(userId, collection, entry.sourceIdHint, value);
}

function assertJournalEntry(scope: AccountMigrationScope, entry: AccountMigrationEntry): void {
  if (!entry || typeof entry !== 'object') throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  const supplement = supplementIdentity(entry.sourceRelPath);
  const pathOk = supplement
    ? supplement.kind === entry.objectKind && supplement.id === entry.sourceIdHint
      && supplement.scope === entry.scopeKey && entry.sourceRelPath === entry.targetRelPath
    : entry.objectKind === 'personal_bot_rules'
    ? PERSONAL_BOT_RULES_REL.exec(entry.sourceRelPath)?.[1] === entry.sourceIdHint
      && entry.targetRelPath === entry.sourceRelPath && entry.scopeKey === 'personal_bot'
    : entry.objectKind === 'legacy_ability_asset' || entry.objectKind === 'legacy_ability_version'
    ? (entry.objectKind === 'legacy_ability_asset' ? ABILITY_ASSET_REL : ABILITY_VERSION_REL).exec(entry.sourceRelPath)?.[1] === entry.sourceIdHint
      && entry.targetRelPath === entry.sourceRelPath && entry.scopeKey === 'recall'
    : entry.objectKind === 'account_config'
    ? CONFIG_REL.test(entry.sourceRelPath) && entry.targetRelPath === 'cloud/config/preferences.json'
    : entry.objectKind === 'agent'
      ? AGENT_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
      : entry.objectKind === 'space_meta'
        ? SPACE_META_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
        : entry.objectKind === 'space_marker'
          ? SPACE_MARKER_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
          : entry.objectKind === 'runtime_task'
            ? RUNTIME_TASK_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
            : entry.objectKind === 'runtime_session'
              ? RUNTIME_SESSION_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
              : entry.objectKind === 'runtime_task_events'
                ? RUNTIME_EVENTS_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                : entry.objectKind === 'space_conversation_file'
                  ? SPACE_CHAT_FILE_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'project_meta'
                    ? PROJECT_META_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'personal_bot_shelf'
                    ? SHELF_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                    : entry.objectKind === 'personal_bot_shelf_visibility'
                      ? SHELF_VISIBILITY_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                : entry.objectKind === 'runtime_request_claim'
                  ? RUNTIME_CLAIM_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'pending_result_delivery'
                    ? PENDING_RESULT_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'kstar_observation_log'
                    ? KSTAR_OBSERVATION_REL.exec(entry.sourceRelPath)?.[1] === entry.sourceIdHint
                      && entry.targetRelPath === entry.sourceRelPath && safeId(entry.scopeKey)
                  : entry.objectKind === 'kstar_episode'
                    ? KSTAR_EPISODE_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'kstar_envelope'
                    ? KSTAR_ENVELOPE_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'kstar_review'
                    ? KSTAR_REVIEW_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'project_conversation_file'
                    ? PROJECT_CHAT_FILE_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'routine_config'
                    ? ROUTINE_CONFIG_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'routine_ledger'
                    ? ROUTINE_LEDGER_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'cognition_store'
                    ? COGNITION_STORE_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'cognition_version_stream'
                    ? COGNITION_VERSION_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'personal_ontology'
                    ? PERSONAL_ONTOLOGY_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'routing_rules'
                    ? ROUTING_RULES_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath
                  : entry.objectKind === 'library_file' || entry.objectKind === 'space_library_file' || entry.objectKind === 'library_reference'
                    ? libraryEntryPathIsValid(entry)
                  : entry.objectKind === 'attachment'
                    ? attachmentEntryPathIsValid(entry)
                  : JSONL_REL.test(entry.sourceRelPath) && entry.targetRelPath === entry.sourceRelPath;
  if (typeof entry.sourceRelPath !== 'string' || !pathOk
    || typeof entry.sourceIdHint !== 'string' || !entry.sourceIdHint
    || typeof entry.scopeKey !== 'string' || !entry.scopeKey
    || !SHA256.test(String(entry.sourceSha256)) || !ENTRY_STATUSES.has(entry.status)) {
    throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
  if (entry.objectKind === 'attachment' && entry.attachmentOwner !== undefined
    && !['global', 'space', 'project'].includes(entry.attachmentOwner)) {
    throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
  if (entry.targetSha256 !== undefined && !SHA256.test(entry.targetSha256)) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  if (entry.status === 'failed' && !entry.reason) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  void scope;
}

function assertJournal(scope: AccountMigrationScope, journal: AccountMigrationJournal): void {
  if (!journal || journal.schemaVersion !== 1 || !PHASES.has(journal.phase) || typeof journal.complete !== 'boolean') {
    throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
  for (const key of ['userId', 'migrationId', 'sourceGeneration', 'targetSchemaVersion', 'sourceRoot', 'targetRoot'] as const) {
    if (journal.scope?.[key] !== scope[key]) throw new AccountMigrationError('E_MIGRATION_SCOPE_CONFLICT');
  }
  if (!Array.isArray(journal.entries) || !Array.isArray(journal.warnings) || !Array.isArray(journal.pendingDomains)) {
    throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
  for (const entry of journal.entries) assertJournalEntry(scope, entry);
  for (const entry of journal.entries) {
    if (entry.objectKind !== 'attachment') continue;
    // Deferred records are reports, not writable children. Every actionable
    // attachment must still name the single global conversation that owns it.
    if (entry.status === 'pending' && entry.reason) continue;
    if (!attachmentParentEntry(entry, journal.entries)) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
  for (const entry of journal.entries) {
    if (entry.objectKind !== 'space_library_file') continue;
    if (entry.status === 'pending' && entry.reason) continue;
    if (!journal.entries.some(row => row.objectKind === 'space_marker' && row.scopeKey === entry.scopeKey)) {
      throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    }
  }
  for (const entry of journal.entries) {
    if (entry.objectKind !== 'cognition_version_stream') continue;
    if (entry.status === 'pending' && entry.reason) continue;
    if (!journal.entries.some(row => row.objectKind === 'cognition_store')) {
      throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    }
  }
  if (journal.shelfReferences !== undefined) {
    if (!Array.isArray(journal.shelfReferences)) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    for (const ref of journal.shelfReferences) {
      if (!ref || typeof ref.agentId !== 'string' || !safeId(ref.agentId)
        || !['verified-user', 'unverified-missing', 'unverified-failed'].includes(ref.status)
        || typeof ref.hidden !== 'boolean' || typeof ref.sourceRelPath !== 'string') {
        throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
      }
    }
  }
  if (journal.spaceIndexes !== undefined) {
    if (!Array.isArray(journal.spaceIndexes)) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    for (const si of journal.spaceIndexes) {
      if (!si || !SPACE_CHAT_INDEX_REL.test(si.relPath) || typeof si.spaceId !== 'string' || !si.spaceId
        || !['array', 'items'].includes(si.shape) || !Array.isArray(si.rows)
        || !SHA256.test(si.sourceSha256) || !['pending', 'written', 'failed'].includes(si.status)) {
        throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
      }
    }
  }
  if (journal.projectIndexes !== undefined) {
    if (!Array.isArray(journal.projectIndexes)) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    for (const pi of journal.projectIndexes) {
      if (!pi || !PROJECT_CHAT_INDEX_REL.test(pi.relPath) || typeof pi.projectId !== 'string' || !safeId(pi.projectId)
        || !['array', 'items'].includes(pi.shape) || !Array.isArray(pi.rows)
        || !SHA256.test(pi.sourceSha256) || !['pending', 'written', 'failed'].includes(pi.status)) {
        throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
      }
    }
  }
  if (journal.index !== null) {
    const index = journal.index;
    if (!index || index.relPath !== 'cloud/chats/_index.json' || !Array.isArray(index.rows)
      || !SHA256.test(index.sourceSha256) || !['pending', 'written', 'failed'].includes(index.status)) {
      throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    }
  }
}

async function assertNoSymlinkComponents(root: string, target: string): Promise<void> {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    if (rel) throw new AccountMigrationError('E_MIGRATION_TARGET_OUTSIDE_ROOT');
    return;
  }
  let current = root;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
      if (!stat.isDirectory() && current !== target) throw new AccountMigrationError('E_MIGRATION_TARGET_NOT_DIRECTORY');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

function journalPathForRoot(scope: AccountMigrationScope, targetRoot: string): string {
  return path.join(targetRoot, '.cogseed-migration', `${scope.migrationId}.json`);
}

async function readJournalUnlocked(scope: AccountMigrationScope, roots: PreparedRoots): Promise<AccountMigrationJournal | null> {
  const file = journalPathForRoot(scope, roots.targetRoot);
  try {
    const stat = await fsp.lstat(file);
    if (stat.isSymbolicLink()) throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
    if (!stat.isFile()) throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
    const journal = JSON.parse(await fsp.readFile(file, 'utf8')) as AccountMigrationJournal;
    assertJournal(scope, journal);
    return journal;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof AccountMigrationError) throw error;
    throw new AccountMigrationError('E_MIGRATION_JOURNAL_CORRUPT');
  }
}

async function writeJournalUnlocked(scope: AccountMigrationScope, roots: PreparedRoots, journal: AccountMigrationJournal): Promise<void> {
  assertJournal(scope, journal);
  // Use the already-authorized real target root; the lexical scope path may be
  // a platform symlink such as /var -> /private/var on macOS.
  const file = journalPathForRoot(scope, roots.targetRoot);
  await assertNoSymlinkComponents(roots.targetRoot, path.dirname(file));
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await assertNoSymlinkComponents(roots.targetRoot, path.dirname(file));
  try {
    if ((await fsp.lstat(file)).isSymbolicLink()) throw new AccountMigrationError('E_MIGRATION_TARGET_ALIAS');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  await writeJson(file, journal);
}

export async function readAccountMigrationJournal(
  scope: AccountMigrationScope,
  authorizedSourceRoot: string,
  authorizedTargetRoot: string,
): Promise<AccountMigrationJournal | null> {
  const roots = await prepareRoots(scope, authorizedSourceRoot, authorizedTargetRoot);
  return withMigrationLock(roots, () => readJournalUnlocked(scope, roots));
}

function nowOf(value?: string): string { return value ?? new Date().toISOString(); }
function hash(value: string | Buffer): string { return createHash('sha256').update(value).digest('hex'); }

/** Stream a target file so an attachment above the inventory hash cap does not
 * have to be materialised in memory just to compare it. */
async function hashFileStream(file: string): Promise<string> {
  const digest = createHash('sha256');
  for await (const chunk of createReadStream(file)) digest.update(chunk as Buffer);
  return digest.digest('hex');
}

/** Copy attachment bytes into a same-directory temp file while hashing, then
 * publish with `link` so an existing target is never replaced. Returns
 * `exists` when the destination appeared first; the caller compares bytes. */
async function publishStreamedFileExclusive(
  source: string,
  target: string,
  expectedSha256: string,
): Promise<'written' | 'exists'> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  let handle: Awaited<ReturnType<typeof fsp.open>> | null = null;
  try {
    handle = await fsp.open(temporary, 'wx');
    const digest = createHash('sha256');
    for await (const chunk of createReadStream(source)) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
      digest.update(buffer);
      let offset = 0;
      while (offset < buffer.length) {
        const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
        if (!bytesWritten) throw new Error('short attachment write');
        offset += bytesWritten;
      }
    }
    await handle.close();
    handle = null;
    if (digest.digest('hex') !== expectedSha256) throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
    try {
      await fsp.link(temporary, target);
      return 'written';
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return 'exists';
      throw error;
    }
  } finally {
    if (handle) await handle.close().catch(() => {});
    await fsp.rm(temporary, { force: true }).catch(() => {});
  }
}

async function readIndexRows(scope: AccountMigrationScope, roots: PreparedRoots): Promise<{ rows: Array<Record<string, unknown>>; malformed: boolean }> {
  const file = path.join(roots.sourceRoot, scope.userId, 'cloud/chats/_index.json');
  try {
    const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
    const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : null);
    if (items) return { rows: items.filter(row => row && typeof row === 'object'), malformed: false };
    return { rows: [], malformed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { rows: [], malformed: false };
    throw new AccountMigrationError('E_MIGRATION_INDEX_UNREADABLE');
  }
}

async function safeDirectoryPath(root: string, target: string): Promise<boolean> {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let current = root;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

async function pathHasSymlink(root: string, target: string): Promise<boolean> {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let current = root;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      if ((await fsp.lstat(current)).isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return false;
}

async function safeRegularPath(root: string, target: string): Promise<boolean> {
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  let current = root;
  for (const segment of rel.split(path.sep)) {
    if (!segment) continue;
    current = path.join(current, segment);
    try {
      const stat = await fsp.lstat(current);
      if (stat.isSymbolicLink()) return false;
      if (current !== target && !stat.isDirectory()) return false;
      if (current === target && !stat.isFile()) return false;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

/** Read only the canonical global/project chat indexes used by
 * `readCogSeedConversationDeliveryBinding`. No space indexes, no meta fallback
 * and no unverified directory scan become destination proof. */
async function readCanonicalConversationRows(root: string, userId: string, cid: string): Promise<{ rows: Array<Record<string, unknown>>; unsafe: boolean }> {
  const accountRoot = path.join(root, userId);
  if (!await safeDirectoryPath(root, accountRoot)) {
    return { rows: [], unsafe: await pathHasSymlink(root, accountRoot) };
  }
  let unsafe = false;
  const indexes = [{ file: path.join(accountRoot, 'cloud/chats/_index.json'), projectId: '' }];
  const projects = path.join(accountRoot, 'cloud/projects');
  let projectDirs: import('node:fs').Dirent[] = [];
  if (await pathHasSymlink(accountRoot, projects)) unsafe = true;
  else if (await safeDirectoryPath(accountRoot, projects)) {
    projectDirs = await fsp.readdir(projects, { withFileTypes: true });
  }
  for (const dir of projectDirs) {
    if (dir.isSymbolicLink()) { unsafe = true; continue; }
    if (!dir.isDirectory()) continue;
    const projectRoot = path.join(projects, dir.name);
    if (!await safeRegularPath(accountRoot, path.join(projectRoot, 'project.json'))) continue;
    indexes.push({ file: path.join(projectRoot, 'chats/_index.json'), projectId: dir.name });
  }
  const rows: Array<Record<string, unknown>> = [];
  for (const { file, projectId } of indexes) {
    if (await pathHasSymlink(root, file)) { unsafe = true; continue; }
    if (!await safeRegularPath(root, file)) continue;
    try {
      const raw = JSON.parse(await fsp.readFile(file, 'utf8'));
      const items = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.items) ? raw.items : []);
      for (const rawRow of items) {
        if (!rawRow || typeof rawRow !== 'object' || Array.isArray(rawRow)
          || (rawRow as { conversation_id?: unknown }).conversation_id !== cid) continue;
        let row = rawRow as Record<string, unknown>;
        const revision = Number(row._sync_rev);
        if (!Number.isFinite(revision) || revision <= 0) {
          const metaFile = path.join(path.dirname(file), cid, 'meta.json');
          if (await pathHasSymlink(root, metaFile)) unsafe = true;
          else if (await safeRegularPath(root, metaFile)) {
            try {
              const meta = JSON.parse(await fsp.readFile(metaFile, 'utf8'));
              if (meta && typeof meta === 'object' && !Array.isArray(meta)) row = { ...row, ...(meta as Record<string, unknown>) };
            } catch { /* recovery copy is non-authoritative */ }
          }
        }
        rows.push(projectId ? { ...row, project_id: projectId } : row);
      }
    } catch { /* unreadable rows are not destination proof */ }
  }
  return { rows, unsafe };
}

async function readVerifiedMigrationBytes(root: string, relpath: string): Promise<Buffer> {
  const file = path.join(root, relpath);
  if (!await safeRegularPath(root, file)) throw new Error('unverified migration file path');
  return fsp.readFile(file);
}

// An observation stream cannot by itself establish an identity. Recheck the
// original account, task and session on both sides. Legacy streams may lack
// an execution-instance record. A present one must agree, even on retry.
async function observationBindingMatches(
  root: string, uid: string, instanceId: string, stream: MigrationObservationStream,
): Promise<boolean> {
  if (!safeId(stream.taskId)) return false;
  try {
    const task = JSON.parse((await readVerifiedMigrationBytes(root, `cloud/cogseed/tasks/${stream.taskId}.json`)).toString('utf8'));
    if (task.ownerId !== uid || task.taskId !== stream.taskId || !safeId(task.sessionId)
      || (stream.traceId !== task.taskId && stream.traceId !== task.traceId)) return false;
    const session = JSON.parse((await readVerifiedMigrationBytes(root, `cloud/cogseed/sessions/${task.sessionId}.json`)).toString('utf8'));
    if (session.ownerId !== uid || session.sessionId !== task.sessionId) return false;
    const instanceFile = `cloud/kstar/execution-instances/${instanceId}.json`;
    try { await fsp.lstat(path.join(root, instanceFile)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true;
      throw error;
    }
    const record = JSON.parse((await readVerifiedMigrationBytes(root, instanceFile)).toString('utf8'));
    const parsed = validateExecutionInstance(record.instance);
    return record.schemaVersion === 1 && record.ownerId === uid && record.id === instanceId
      && parsed.ok && parsed.value.instanceId === instanceId && parsed.value.taskId === stream.taskId
      && parsed.value.runId === stream.runId && parsed.value.traceId === stream.traceId;
  } catch { return false; }
}

async function verifiedObservationSource(
  sourceRoot: string, uid: string, entry: AccountMigrationEntry, bytes: Buffer,
): Promise<MigrationObservationStream> {
  const stream = readMigrationObservations(entry.sourceIdHint, bytes);
  if (typeof stream === 'string' || stream.taskId !== entry.scopeKey
    || !await observationBindingMatches(sourceRoot, uid, entry.sourceIdHint, stream)) {
    throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
  }
  return stream;
}

async function outboxTargetFailure(
  roots: PreparedRoots,
  scope: AccountMigrationScope,
  executionId: string,
  sourceBytes: Buffer,
): Promise<string | null> {
  let record;
  try {
    record = validatePendingResultDeliveryRecord(scope.userId, executionId, JSON.parse(sourceBytes.toString('utf8')));
  } catch { return 'outbox-invalid'; }
  const accountRoot = path.join(roots.targetRoot, scope.userId);
  const taskFile = path.join(accountRoot, 'cloud/cogseed/tasks', `${record.taskId}.json`);
  const sessionFile = path.join(accountRoot, 'cloud/cogseed/sessions', `${record.sessionId}.json`);
  if (!await safeRegularPath(roots.targetRoot, taskFile)) return 'target-task-unverified';
  let task: Record<string, unknown>;
  try { task = JSON.parse(await fsp.readFile(taskFile, 'utf8')) as Record<string, unknown>; } catch { return 'target-task-unverified'; }
  if (!task || task.ownerId !== scope.userId || task.taskId !== record.taskId || task.sessionId !== record.sessionId
    || task.executionId !== record.executionId || task.conversationId !== record.conversationId
    || task.agentId !== record.agentId) return 'target-task-binding-mismatch';
  if (task.executionKind === 'group-chat') return 'group-chat-unsupported';
  if (!await safeRegularPath(roots.targetRoot, sessionFile)) return 'target-session-unverified';
  let session: Record<string, unknown>;
  try { session = JSON.parse(await fsp.readFile(sessionFile, 'utf8')) as Record<string, unknown>; } catch { return 'target-session-unverified'; }
  if (!session || session.ownerId !== scope.userId || session.sessionId !== record.sessionId) {
    return 'target-session-binding-mismatch';
  }
  if (record.schemaVersion === 2
    && (session.conversationId !== record.conversationId || session.agentId !== record.agentId)) return 'target-session-binding-mismatch';
  if (record.schemaVersion === 2 && session.lifecycleState !== 'active') return 'target-session-inactive';
  const targetScope = await readCanonicalConversationRows(roots.targetRoot, scope.userId, record.conversationId);
  if (targetScope.unsafe || targetScope.rows.length !== 1) return 'target-conversation-unverified';
  const targetRow = targetScope.rows[0];
  if (typeof targetRow.deleted_at === 'string' && targetRow.deleted_at.length) return 'target-conversation-deleted';
  if ((targetRow.space_id ?? null) !== (task.spaceId ?? null)) return 'target-space-unverified';
  if ((targetRow.project_id ?? null) !== null) return 'target-project-unverified';
  if (record.schemaVersion === 2
    && targetRow._cogseed_result_generation !== record.destinationGeneration) return 'target-generation-changed';
  return null;
}

async function assertClassicFileSource(roots: PreparedRoots): Promise<void> {
  const stateDb = path.join(roots.sourceRoot, roots.userId, 'cloud', 'state.db');
  try { await fsp.lstat(stateDb); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
  throw new AccountMigrationError('E_MIGRATION_STATE_DB_UNSUPPORTED', 'This account requires a Clean-Core database export.');
}

function isValidRuleTimestamp(value: unknown): boolean {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

function personalBotRulesFailure(raw: Record<string, unknown>, agentId: string, assets: ReadonlySet<string>): string | undefined {
  if (raw?.version !== 1 || raw.agentId !== agentId || !Array.isArray(raw.rules)) return 'damaged-personal-bot-rules';
  const ids = new Set<string>();
  let active = 0;
  for (const rule of raw.rules) {
    if (!rule || typeof rule.ruleId !== 'string' || !safeId(rule.ruleId) || ids.has(rule.ruleId)
      || typeof rule.assetId !== 'string' || !safeId(rule.assetId)
      || typeof rule.assetVersion !== 'string' || !rule.assetVersion.trim() || rule.assetVersion.length > 60
      || typeof rule.purpose !== 'string' || !rule.purpose.trim() || rule.purpose.length > 200
      || !isValidRuleTimestamp(rule.confirmedAt) || (rule.revokedAt !== undefined && !isValidRuleTimestamp(rule.revokedAt))
      || (rule.sourceTaskId !== undefined && (typeof rule.sourceTaskId !== 'string' || !safeId(rule.sourceTaskId)))) {
      return 'damaged-personal-bot-rules';
    }
    if (rule.revokedAt === undefined) {
      active += 1;
      if (active > MAX_PERSONAL_BOT_RULES) return 'damaged-personal-bot-rules';
      if (!assets.has(rule.assetId)) return 'personal-bot-rule-asset-unverified';
    }
    ids.add(rule.ruleId);
  }
}

async function targetEntryMatches(root: string, uid: string, entry: AccountMigrationEntry | undefined): Promise<boolean> {
  if (!entry || entry.reason || (entry.status !== 'written' && entry.status !== 'skipped')) return false;
  const file = path.join(root, uid, entry.targetRelPath);
  return await safeRegularPath(root, file) && await hashFileStream(file).catch(() => '') === entry.sourceSha256;
}

async function verifyPersonalBotRuleTargets(
  root: string, uid: string, entry: AccountMigrationEntry, body: Buffer, entries: AccountMigrationEntry[],
): Promise<string | undefined> {
  const raw = JSON.parse(body.toString('utf8')) as Record<string, unknown>;
  const ruleRows = Array.isArray(raw.rules) ? raw.rules : [];
  const activeIds = new Set<string>(ruleRows.filter(row => row?.revokedAt === undefined && typeof row?.assetId === 'string').map(row => row.assetId));
  const matched = new Set<string>();
  const store = activeIds.size ? entries.find(row => row.objectKind === 'cognition_store') : undefined;
  if (store && await targetEntryMatches(root, uid, store)) {
    const bytes = await readVerifiedMigrationBytes(root, path.join(uid, store.targetRelPath));
    const objects = JSON.parse(bytes.toString('utf8')).objects ?? {};
    for (const id of activeIds) if (Object.hasOwn(objects, id)) matched.add(id);
  }
  for (const id of activeIds) {
    if (matched.has(id)) continue;
    const asset = entries.find(row => row.objectKind === 'legacy_ability_asset' && row.sourceIdHint === id);
    if (await targetEntryMatches(root, uid, asset)) matched.add(id);
  }
  return personalBotRulesFailure(raw, entry.sourceIdHint, matched);
}

export async function previewAccountMigrationFiles(options: AccountMigrationPreviewOptions): Promise<AccountMigrationJournal> {
  const scope = options.scope;
  const roots = await prepareRoots(scope, options.authorizedSourceRoot, options.authorizedTargetRoot);
  return withMigrationLock(roots, async () => {
    await assertClassicFileSource(roots);
    const existing = await readJournalUnlocked(scope, roots);
    if (existing && !options.reset) {
      if (existing.scope.sourceGeneration !== scope.sourceGeneration) throw new AccountMigrationError('E_MIGRATION_CHECKPOINT_CONFLICT');
      return existing;
    }
    const inventory = await inventoryAccountData({
      root: roots.sourceRoot, authorizedRoot: options.authorizedSourceRoot, userId: scope.userId,
      maxHashBytesByDomain: { attachments: MAX_ATTACHMENT_HASH_BYTES, contexts: 200 * 1024 * 1024, spaces: 200 * 1024 * 1024, cognition: 64 * 1024 * 1024 },
    });
    if (!inventory.complete) throw new AccountMigrationError('E_MIGRATION_INCOMPLETE_SOURCE');
    if (inventory.entries.some(entry => entry.hashSkipped)) throw new AccountMigrationError('E_MIGRATION_HASH_SKIPPED');
    const warnings: AccountMigrationWarning[] = [];
    const pendingDomains = new Set<string>();
    const configEntries: AccountInventoryEntry[] = [];
    const entries: AccountMigrationEntry[] = [];
    const indexRows: Array<Record<string, unknown>> = [];
    const spaceMetaIds = new Set<string>();
    const validatedSessionIds = new Set<string>();
    const sessionBindings = new Map<string, { conversationId?: string; agentId?: string; lifecycleState?: string }>();
    const taskBindings = new Map<string, { sessionId: string; requestId: string; conversationId?: string; agentId?: string; spaceId?: string; executionId?: string; executionKind?: string }>();
    for (const entry of inventory.entries) {
      if (!SPACE_META_REL.test(entry.relPath)) continue;
      try {
        const record = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
        const id = path.posix.basename(entry.relPath, '.json');
        const owner = record.owner_id ?? record.ownerId;
        if (record.space_id === id && (typeof owner !== 'string' || owner === scope.userId)) spaceMetaIds.add(id);
      } catch { /* main pass records the failure */ }
    }
    for (const entry of inventory.entries) {
      if (!RUNTIME_SESSION_REL.test(entry.relPath)) continue;
      try {
        const record = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
        const id = path.posix.basename(entry.relPath, '.json');
        if (record.sessionId === id && record.ownerId === scope.userId) {
          validatedSessionIds.add(id);
          sessionBindings.set(id, {
            ...(typeof record.conversationId === 'string' ? { conversationId: record.conversationId } : {}),
            ...(typeof record.agentId === 'string' ? { agentId: record.agentId } : {}),
            ...(typeof record.lifecycleState === 'string' ? { lifecycleState: record.lifecycleState } : {}),
          });
        }
      } catch { /* main pass records the failure */ }
    }
    for (const entry of inventory.entries) {
      if (!RUNTIME_TASK_REL.test(entry.relPath)) continue;
      try {
        const record = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
        const id = path.posix.basename(entry.relPath, '.json');
        if (record.taskId === id && record.ownerId === scope.userId
          && typeof record.sessionId === 'string' && validatedSessionIds.has(record.sessionId)
          && typeof record.requestId === 'string') {
          taskBindings.set(id, {
            sessionId: record.sessionId, requestId: record.requestId,
            ...(typeof record.conversationId === 'string' ? { conversationId: record.conversationId } : {}),
            ...(typeof record.agentId === 'string' ? { agentId: record.agentId } : {}),
            ...(typeof record.spaceId === 'string' ? { spaceId: record.spaceId } : {}),
            ...(typeof record.executionId === 'string' ? { executionId: record.executionId } : {}),
            ...(typeof record.executionKind === 'string' ? { executionKind: record.executionKind } : {}),
          });
        }
      } catch { /* main pass records the failure */ }
    }
    const markerTargets = new Map<string, number>();
    for (const entry of inventory.entries) {
      if (!SPACE_MARKER_REL.test(entry.relPath)) continue;
      try {
        const id = (await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')).trim();
        markerTargets.set(id, (markerTargets.get(id) ?? 0) + 1);
      } catch { /* damaged marker handled in the main pass */ }
    }
    const spaceDirIds = new Map<string, string>();
    for (const entry of inventory.entries) {
      if (!SPACE_MARKER_REL.test(entry.relPath)) continue;
      try {
        const id = (await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')).trim();
        const dir = entry.relPath.split('/')[2];
        if (dir && spaceMetaIds.has(id) && (markerTargets.get(id) ?? 0) === 1) spaceDirIds.set(dir, id);
      } catch { /* main pass records the failure */ }
    }
    const spaceIndexDrafts: NonNullable<AccountMigrationJournal['spaceIndexes']> = [];
    const indexedSpaceCids = new Set<string>();
    // Any cid listed by any space index means a space association exists, even
    // when that space itself is not verified yet. It blocks a global/project
    // attachment from being claimed without a verified space owner.
    const spaceClaimedCids = new Set<string>();
    const spaceClaimDirsByCid = new Map<string, Set<string>>();
    for (const entry of inventory.entries) {
      if (!SPACE_CHAT_INDEX_REL.test(entry.relPath)) continue;
      const dir = entry.relPath.split('/')[2] ?? '';
      const spaceId = spaceDirIds.get(dir);
      let shape: 'array' | 'items' = 'array';
      let sourceRows: unknown[] | null = null;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as unknown;
        shape = Array.isArray(raw) ? 'array' : 'items';
        sourceRows = Array.isArray(raw) ? raw
          : (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : null);
      } catch { sourceRows = null; }
      if (!sourceRows) {
        if (spaceId) {
          spaceIndexDrafts.push({
            relPath: entry.relPath, spaceId, shape: 'array', rows: [],
            sourceSha256: hash('[]\n'), status: 'failed', reason: 'damaged-space-index',
          });
        }
        continue;
      }
      for (const row of sourceRows) {
        if (row && typeof row === 'object' && typeof (row as { conversation_id?: unknown }).conversation_id === 'string') {
          const cid = String((row as { conversation_id: string }).conversation_id);
          spaceClaimedCids.add(cid);
          const dirs = spaceClaimDirsByCid.get(cid) ?? new Set<string>();
          dirs.add(spaceId ?? dir);
          spaceClaimDirsByCid.set(cid, dirs);
        }
      }
      if (!spaceId) continue;
      const rows = sourceRows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'
        && typeof (row as { conversation_id?: unknown }).conversation_id === 'string'
        && ((row as { space_id?: unknown }).space_id === undefined || (row as { space_id?: unknown }).space_id === spaceId)));
      const expected = shape === 'array' ? rows : { items: rows };
      for (const row of rows) {
        const cid = String(row.conversation_id);
        indexedSpaceCids.add(`${dir}\u0000${cid}`);
      }
      spaceIndexDrafts.push({
        relPath: entry.relPath, spaceId, shape, rows,
        sourceSha256: hash(`${JSON.stringify(expected)}\n`), status: 'pending',
      });
    }
    let sourceCognitionStore: Record<string, unknown> | null = null;
    try {
      sourceCognitionStore = JSON.parse(await fsp.readFile(
        path.join(roots.sourceRoot, scope.userId, 'cloud/cognition/cognition-store.json'), 'utf8')) as Record<string, unknown>;
    } catch { sourceCognitionStore = null; }
    const sourceCognitionObjects = sourceCognitionStore
      && sourceCognitionStore.objects && typeof sourceCognitionStore.objects === 'object'
      && !Array.isArray(sourceCognitionStore.objects)
      ? sourceCognitionStore.objects as Record<string, Record<string, unknown>> : null;
    const sourceCognitionMode = sourceCognitionStore && sourceCognitionStore.compatibility
      && typeof sourceCognitionStore.compatibility === 'object'
      ? String((sourceCognitionStore.compatibility as { mode?: unknown }).mode ?? '') : '';

    const sourceAccountRoot = path.join(roots.sourceRoot, scope.userId);
    for (const row of inventory.entries) {
      const identity = supplementIdentity(row.relPath);
      if (!identity) continue;
      const entry: AccountMigrationEntry = {
        objectKind: identity.kind, sourceIdHint: identity.id, scopeKey: identity.scope,
        sourceRelPath: row.relPath, targetRelPath: row.relPath, sourceSha256: row.sha256!, status: 'pending',
      };
      try {
        const bytes = await readVerifiedMigrationBytes(sourceAccountRoot, row.relPath);
        if (hash(bytes) !== row.sha256) throw new Error('source changed after inventory');
        await validateSupplement(scope.userId, sourceAccountRoot, entry, bytes);
      } catch {
        entry.status = 'failed';
        entry.reason = 'legacy-record-invalid';
        entry.retryable = false;
        warnings.push({ code: 'identity-mismatch', sourceRelPath: row.relPath, detail: entry.reason });
      }
      entries.push(entry);
    }
    const recallEntries = inventory.entries.filter(entry => entry.domain === 'recall');
    recallEntries.sort((left, right) => Number(ABILITY_ASSET_REL.test(right.relPath)) - Number(ABILITY_ASSET_REL.test(left.relPath)));
    const purgedAssets = new Set<string>();
    for (const entry of recallEntries) {
      if (supplementIdentity(entry.relPath)) continue;
      const match = ABILITY_ASSET_REL.exec(entry.relPath);
      const version = ABILITY_VERSION_REL.exec(entry.relPath);
      if (!match && !version) { pendingDomains.add('recall'); continue; }
      const assetId = (match ?? version)![1];
      let reason: string | undefined;
      let status: AccountMigrationEntry['status'] = 'pending';
      try {
        if (sourceCognitionMode === 'unified') {
          reason = 'recall-shadow-or-unified-history';
        } else if (match) {
          const bytes = await readVerifiedMigrationBytes(sourceAccountRoot, entry.relPath);
          const asset = parseAbilityAssetRecord(validateRecallRecord(scope.userId, assetId, JSON.parse(bytes.toString('utf8'))));
          if (asset.status === 'purged') {
            purgedAssets.add(assetId);
            if (asset.title || asset.statement) throw new Error('purged record contains content');
          }
        } else if (purgedAssets.has(assetId)) {
          reason = 'purged-recall-asset-history';
        } else {
          const file = path.join(sourceAccountRoot, entry.relPath);
          if (!await safeRegularPath(sourceAccountRoot, file)) throw new Error('unverified version data');
          const rows = mergeAssetHistory(readAssetHistory(scope.userId, file));
          for (const row of rows) {
            if (parseAbilityAssetVersion(row).assetId !== assetId) throw new Error('asset history identity mismatch');
          }
        }
      } catch {
        status = 'failed';
        reason = match ? 'damaged-recall-asset' : 'damaged-recall-asset-version';
      }
      if (reason) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: reason });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath,
        objectKind: match ? 'legacy_ability_asset' : 'legacy_ability_version', sourceIdHint: assetId,
        scopeKey: 'recall', sourceSha256: entry.sha256!, status,
        ...(reason ? { reason, retryable: false } : {}),
      });
    }

    const claimTaskIds = new Map<string, string>();
    for (const entry of inventory.entries) {
      if (!RUNTIME_CLAIM_REL.test(entry.relPath)) continue;
      try {
        const record = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
        const requestId = path.posix.basename(entry.relPath, '.json');
        if (record.requestId === requestId && typeof record.taskId === 'string' && taskBindings.has(record.taskId)) {
          claimTaskIds.set(requestId, record.taskId);
        }
      } catch { /* main pass records the failure */ }
    }
    for (const entry of inventory.entries) {
      if (supplementIdentity(entry.relPath)) continue;
      if (entry.domain === 'recall') continue;
      if (entry.domain === 'agents' || entry.domain === 'spaces') {
        const kind = entry.domain === 'agents' && AGENT_REL.test(entry.relPath) ? 'agent'
          : entry.domain === 'spaces' && SPACE_META_REL.test(entry.relPath) ? 'space_meta'
            : entry.domain === 'spaces' && SPACE_MARKER_REL.test(entry.relPath) ? 'space_marker'
              : entry.domain === 'spaces' && SPACE_CHAT_FILE_REL.test(entry.relPath) ? 'space_conversation_file'
                : null;
        if (!kind) {
          if (entry.domain === 'spaces' && (entry.relPath.includes('/chat_attachments/')
            || entry.relPath.includes('/contexts/') || SPACE_CHAT_INDEX_REL.test(entry.relPath))) continue;
          pendingDomains.add(entry.domain);
          continue;
        }
        if (kind === 'space_conversation_file') {
          const dir = entry.relPath.split('/')[2] ?? '';
          const cid = path.posix.basename(entry.relPath, '.jsonl');
          const spaceId = spaceDirIds.get(dir);
          const failure = !spaceId ? 'space-marker-unverified'
            : !indexedSpaceCids.has(`${dir}\u0000${cid}`) ? 'space-index-missing' : null;
          if (!spaceId) { pendingDomains.add('spaces'); continue; }
          if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
          entries.push({
            sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: kind,
            sourceIdHint: cid, scopeKey: spaceId, sourceSha256: entry.sha256!,
            status: failure ? 'failed' : 'pending',
            ...(failure ? { reason: failure, retryable: false } : {}),
          });
          continue;
        }
        let failure: string | null = null;
        let scopeKey = 'account';
        try {
          const text = await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8');
          if (kind === 'space_marker') {
            const id = text.trim();
            scopeKey = id || 'unverified';
            if (!spaceMetaIds.has(id)) failure = 'space-marker-missing-meta';
            else if ((markerTargets.get(id) ?? 0) > 1) failure = 'space-marker-conflict';
          } else {
            const record = JSON.parse(text) as Record<string, unknown>;
            if (kind === 'agent' && record.agent_id !== path.posix.basename(path.posix.dirname(entry.relPath))) failure = 'agent-id-mismatch';
            if (kind === 'space_meta' && record.space_id !== path.posix.basename(entry.relPath, '.json')) failure = 'space-id-mismatch';
            const owner = record.owner_id ?? record.ownerId;
            if (typeof owner === 'string' && owner !== scope.userId) failure = 'owner-mismatch';
          }
        } catch { failure = kind === 'space_marker' ? 'damaged-space-marker' : 'damaged-json'; }
        if (failure) warnings.push({ code: failure.startsWith('space-marker') ? 'space-marker-conflict' : 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: kind,
          sourceIdHint: entry.sourceIdHint, scopeKey,
          sourceSha256: entry.sha256!,
          status: failure ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'cogseed_tasks') {
        const kind = RUNTIME_TASK_REL.test(entry.relPath) ? 'runtime_task'
          : RUNTIME_SESSION_REL.test(entry.relPath) ? 'runtime_session'
            : RUNTIME_EVENTS_REL.test(entry.relPath) ? 'runtime_task_events'
              : RUNTIME_CLAIM_REL.test(entry.relPath) ? 'runtime_request_claim' : null;
        if (!kind) { pendingDomains.add('cogseed_tasks'); continue; }
        let failure: string | null = null;
        const stem = path.posix.basename(entry.relPath).replace(/\.(json|jsonl)$/, '');
        try {
          const text = await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8');
          if (kind === 'runtime_task_events') {
            let previous = 0;
            for (const line of text.split('\n')) {
              if (!line.trim()) continue;
              const event = JSON.parse(line) as Record<string, unknown>;
              const binding = event.taskId === stem ? taskBindings.get(stem) : undefined;
              if (event.schemaVersion !== 1 || typeof event.eventId !== 'string' || event.taskId !== stem
                || typeof event.sessionId !== 'string' || !binding || event.sessionId !== binding.sessionId
                || !Number.isInteger(event.sequence) || Number(event.sequence) <= previous) {
                failure = 'event-identity-mismatch';
                break;
              }
              previous = Number(event.sequence);
            }
            if (!failure && !taskBindings.has(stem)) failure = 'event-task-missing';
          } else {
            const record = JSON.parse(text) as Record<string, unknown>;
            if (kind === 'runtime_task' && record.taskId !== stem) failure = 'task-id-mismatch';
            if (kind === 'runtime_session' && record.sessionId !== stem) failure = 'session-id-mismatch';
            if (kind === 'runtime_request_claim' && record.requestId !== stem) failure = 'request-id-mismatch';
            if ((kind === 'runtime_task' || kind === 'runtime_session') && record.ownerId !== scope.userId) failure = 'owner-mismatch';
            if (kind === 'runtime_task' && !failure && !taskBindings.has(stem)) failure = 'task-session-missing';
            if (kind === 'runtime_request_claim') {
              if (record.ownerId !== scope.userId) failure = 'owner-mismatch';
              if (!failure && (typeof record.taskId !== 'string' || !taskBindings.has(record.taskId))) failure = 'claim-task-missing';
              if (!failure) {
                const binding = taskBindings.get(String(record.taskId))!;
                if (binding.requestId !== record.requestId) failure = 'claim-request-mismatch';
              }
            }
          }
        } catch { failure = 'damaged-json'; }
        if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: kind,
          sourceIdHint: entry.sourceIdHint,
          scopeKey: kind === 'runtime_task' ? String(taskBindings.get(stem)?.sessionId ?? 'unverified')
            : kind === 'runtime_task_events' ? stem
              : kind === 'runtime_request_claim' ? String(claimTaskIds.get(stem) ?? 'unverified')
                : 'account',
          sourceSha256: entry.sha256!,
          status: failure ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'projects') {
        if (!PROJECT_META_REL.test(entry.relPath)) {
          // Project chat indexes/files and the project attachment pool are
          // classified after all project metadata entries exist.
          if (PROJECT_CHAT_INDEX_REL.test(entry.relPath) || PROJECT_CHAT_FILE_REL.test(entry.relPath)
            || entry.relPath.includes('/chat_attachments/')) continue;
          pendingDomains.add('projects');
          continue;
        }
        const pid = entry.relPath.split('/')[2] ?? '';
        let failure: string | null = null;
        try {
          const record = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
          if (record.project_id !== pid) failure = 'project-id-mismatch';
          const owner = record.owner_id ?? record.ownerId;
          if (typeof owner === 'string' && owner !== scope.userId) failure = 'owner-mismatch';
          const spaceId = record.space_id;
          if (!failure && typeof spaceId === 'string' && !spaceMetaIds.has(spaceId)) failure = 'project-space-association-unverified';
        } catch { failure = 'damaged-json'; }
        if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'project_meta',
          sourceIdHint: pid, scopeKey: 'account', sourceSha256: entry.sha256!,
          status: failure ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'result_outbox') continue;
      if (entry.domain === 'kstar') {
        const instanceId = KSTAR_OBSERVATION_REL.exec(entry.relPath)?.[1];
        if (instanceId) {
          const account = path.join(roots.sourceRoot, scope.userId);
          const bytes = await readVerifiedMigrationBytes(account, entry.relPath);
          if (hash(bytes) !== entry.sha256) throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
          const stream = readMigrationObservations(instanceId, bytes);
          const failure = typeof stream === 'string' ? stream
            : !taskBindings.has(stream.taskId) || !await observationBindingMatches(account, scope.userId, instanceId, stream)
              ? 'kstar-observation-owner-unverified' : undefined;
          const damaged = typeof stream === 'string' ? [] : stream.damaged;
          if (failure || damaged.length) pendingDomains.add('kstar');
          if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
          for (const line of damaged) warnings.push({
            code: 'damaged-jsonl', sourceRelPath: entry.relPath, detail: `kstar-observation-line:${line}`,
          });
          entries.push({
            sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'kstar_observation_log',
            sourceIdHint: instanceId, scopeKey: typeof stream !== 'string' && safeId(stream.taskId) ? stream.taskId : 'unverified',
            sourceSha256: entry.sha256!,
            status: failure === 'kstar-observation-conflict' ? 'conflict' : failure ? 'failed' : 'pending',
            ...(failure ? { reason: failure, retryable: false } : {}),
          });
        } else if (!KSTAR_EPISODE_REL.test(entry.relPath) && !KSTAR_REVIEW_REL.test(entry.relPath) && !KSTAR_ENVELOPE_REL.test(entry.relPath)) pendingDomains.add('kstar');
        continue;
      }
      if (entry.domain === 'personal_bot') {
        const agentId = PERSONAL_BOT_RULES_REL.exec(entry.relPath)?.[1];
        if (agentId) {
          const verifiedAgent = entries.some(row => row.objectKind === 'agent' && !row.reason
            && row.sourceRelPath === `cloud/agents/${agentId}/agent.json`);
          const assets = new Set(entries.filter(row => row.objectKind === 'legacy_ability_asset' && !row.reason).map(row => row.sourceIdHint));
          if (entries.some(row => row.objectKind === 'cognition_store' && !row.reason)) {
            for (const id of Object.keys(sourceCognitionObjects ?? {})) assets.add(id);
          }
          let reason: string | undefined;
          try {
            const bytes = await readVerifiedMigrationBytes(sourceAccountRoot, entry.relPath);
            reason = personalBotRulesFailure(JSON.parse(bytes.toString('utf8')), agentId, assets);
            if (!reason && !verifiedAgent) reason = 'personal-bot-rule-agent-unverified';
          } catch { reason = 'damaged-personal-bot-rules'; }
          if (reason) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: reason });
          entries.push({
            sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'personal_bot_rules',
            sourceIdHint: agentId, scopeKey: 'personal_bot', sourceSha256: entry.sha256!,
            status: reason === 'damaged-personal-bot-rules' ? 'failed' : 'pending',
            ...(reason ? { reason, retryable: false } : {}),
          });
          continue;
        }
        if (!SHELF_REL.test(entry.relPath) && !SHELF_VISIBILITY_REL.test(entry.relPath)) {
          pendingDomains.add('personal_bot');
          continue;
        }
        // handled in the paired shelf/visibility block below
        continue;
      }
      if (entry.domain === 'config') {
        if (CONFIG_REL.test(entry.relPath)) configEntries.push(entry);
        else pendingDomains.add('config');
        continue;
      }
      if (entry.domain === 'cognition') {
        const versionMatch = COGNITION_VERSION_REL.exec(entry.relPath);
        const kind = COGNITION_STORE_REL.test(entry.relPath) ? 'cognition_store'
          : versionMatch ? 'cognition_version_stream'
            : PERSONAL_ONTOLOGY_REL.test(entry.relPath) ? 'personal_ontology'
              : ROUTING_RULES_REL.test(entry.relPath) ? 'routing_rules' : null;
        if (!kind) { pendingDomains.add('cognition'); continue; }
        let failure: string | null = null;
        try {
          const text = (await readVerifiedMigrationBytes(
            path.join(roots.sourceRoot, scope.userId), entry.relPath)).toString('utf8');
          if (kind === 'personal_ontology') {
            if (sourceCognitionMode === 'unified') {
              warnings.push({
                code: 'unsupported-domain', sourceRelPath: entry.relPath,
                detail: 'po-shadowed-by-unified-cognition-store',
              });
              continue;
            }
            const raw = JSON.parse(text) as Record<string, unknown>;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 2
              || !Array.isArray(raw.groups) || (raw.trash !== undefined && !Array.isArray(raw.trash))) {
              failure = 'damaged-personal-ontology';
            }
          } else if (kind === 'cognition_store') {
            failure = cognitionStoreFailure(JSON.parse(text), scope.userId);
          } else if (kind === 'cognition_version_stream') {
            const objectId = versionMatch![1];
            if (sourceCognitionMode === 'mirror') {
              failure = 'cognition-store-unverified';
            } else if (!sourceCognitionObjects || !Object.prototype.hasOwnProperty.call(sourceCognitionObjects, objectId)) {
              failure = 'cognition-store-unverified';
            } else {
              failure = cognitionVersionFailure(text);
            }
          } else {
            const raw = JSON.parse(text) as Record<string, unknown>;
            if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.schemaVersion !== 1
              || !Array.isArray(raw.rules) || raw.rules.length > 200
              || !Array.isArray(raw.corrections) || raw.corrections.length > 100
              || raw.rules.some(rule => !rule || typeof rule !== 'object' || Array.isArray(rule)
                || typeof (rule as { id?: unknown }).id !== 'string'
                || typeof (rule as { home?: unknown }).home !== 'string'
                || typeof (rule as { note?: unknown }).note !== 'string')
              || raw.corrections.some(row => !row || typeof row !== 'object' || Array.isArray(row)
                || typeof (row as { statement?: unknown }).statement !== 'string'
                || typeof (row as { toHome?: unknown }).toHome !== 'string')) {
              failure = 'damaged-routing-rules';
            }
          }
        } catch {
          failure = kind === 'cognition_store' ? 'damaged-cognition-store'
            : kind === 'cognition_version_stream' ? 'damaged-cognition-version'
              : kind === 'personal_ontology' ? 'damaged-personal-ontology' : 'damaged-routing-rules';
        }
        const deferred = failure === 'cognition-mirror-store-unpaired' || failure === 'cognition-store-unverified';
        if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: kind,
          sourceIdHint: versionMatch ? versionMatch[1] : path.posix.basename(entry.relPath, '.json'),
          scopeKey: 'cognition', sourceSha256: entry.sha256!,
          status: failure && !deferred ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'routines') {
        const match = ROUTINE_CONFIG_REL.exec(entry.relPath);
        if (!match) { pendingDomains.add('routines'); continue; }
        const taskId = match[1];
        let failure: string | null = null;
        try {
          const text = (await readVerifiedMigrationBytes(
            path.join(roots.sourceRoot, scope.userId), entry.relPath)).toString('utf8');
          const raw = JSON.parse(text) as Record<string, unknown>;
          failure = routineConfigFailure(taskId, raw);
          if (!failure && Array.isArray(raw.attachments) && raw.attachments.length) {
            warnings.push({ code: 'unsupported-domain', sourceRelPath: entry.relPath, detail: 'routine-attachments-pending' });
          }
        } catch { failure = 'damaged-routine-config'; }
        if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'routine_config',
          sourceIdHint: taskId, scopeKey: 'routine', sourceSha256: entry.sha256!,
          status: failure ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'routine_ledger') {
        if (!ROUTINE_LEDGER_REL.test(entry.relPath)) { pendingDomains.add('routine_ledger'); continue; }
        let failure: string | null = null;
        try {
          const text = (await readVerifiedMigrationBytes(
            path.join(roots.sourceRoot, scope.userId), entry.relPath)).toString('utf8');
          const seen = new Set<string>();
          for (const line of text.split('\n')) {
            if (!line.trim()) continue;
            const row = JSON.parse(line) as Record<string, unknown>;
            if (!routineLedgerRowValid(row)) { failure = 'damaged-routine-ledger'; break; }
            const occupancy = `${String(row.routineId)}\u0000${String(row.plannedAtUtc ?? row.runKey)}`;
            if (!seen.add(occupancy)) { failure = 'duplicate-routine-ledger'; break; }
          }
        } catch { failure = 'damaged-routine-ledger'; }
        if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
        entries.push({
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'routine_ledger',
          sourceIdHint: 'routine-runs', scopeKey: 'routine', sourceSha256: entry.sha256!,
          status: failure ? 'failed' : 'pending',
          ...(failure ? { reason: failure, retryable: false } : {}),
        });
        continue;
      }
      if (entry.domain === 'attachments') {
        // Classified below, after the canonical conversation index proved which
        // cid belongs to a global conversation.
        continue;
      }
      if (entry.domain === 'contexts' || entry.domain === 'discover') {
        // Classified below by the library owner's path/format rules.
        continue;
      }
      if (entry.domain !== 'chats') { pendingDomains.add(entry.domain); continue; }
      if (!CONVERSATION_FILE.test(entry.relPath) && /\/chats\/[^/]+\.jsonl$/.test(entry.relPath)) pendingDomains.add('project_or_space_chats');
    }
    // Personal and space library originals. Derived indexes, hidden render
    // copies and `_INDEX.md` are rebuilt by their owners and are never copied.
    const personalLibraryPaths = new Set<string>();
    for (const entry of inventory.entries) {
      if (entry.domain !== 'contexts') continue;
      if (entry.relPath === LIBRARY_METADATA_REL) continue;
      const rel = personalLibraryRel(entry.relPath);
      if (rel === null) continue;
      if (isDerivedLibraryRel(rel)) {
        warnings.push({ code: 'unsupported-domain', sourceRelPath: entry.relPath, detail: `derived-library:${rel}` });
        continue;
      }
      const failure = libraryPathFailure(rel, false);
      if (!failure) personalLibraryPaths.add(rel);
      else warnings.push({ code: 'unsupported-domain', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'library_file',
        sourceIdHint: rel, scopeKey: 'library', sourceSha256: entry.sha256!,
        status: 'pending', ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }
    for (const entry of inventory.entries) {
      if (entry.domain !== 'spaces') continue;
      const identity = spaceLibraryIdentity(entry.relPath);
      if (!identity) continue;
      if (isDerivedLibraryRel(identity.rel)) {
        warnings.push({ code: 'unsupported-domain', sourceRelPath: entry.relPath, detail: `derived-space-library:${identity.rel}` });
        continue;
      }
      const spaceId = spaceDirIds.get(identity.dir);
      let failure = spaceId ? libraryPathFailure(identity.rel, true) : 'space-marker-unverified';
      if (!failure && !entries.some(row => row.objectKind === 'space_marker' && row.scopeKey === spaceId)) {
        failure = 'space-marker-unverified';
      }
      if (failure) warnings.push({ code: 'unsupported-domain', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'space_library_file',
        sourceIdHint: spaceId ? `${spaceId}/${identity.rel}` : `${identity.dir}/${identity.rel}`,
        scopeKey: spaceId ?? 'unverified', sourceSha256: entry.sha256!,
        status: 'pending', ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }
    for (const entry of inventory.entries) {
      if (entry.domain !== 'discover') continue;
      if (entry.relPath !== DISCOVER_SUBSCRIPTIONS_REL && entry.relPath !== DISCOVER_FEISHU_REL) {
        pendingDomains.add('discover');
        continue;
      }
      let failure: string | null = null;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1) throw new Error('shape');
        if (entry.relPath === DISCOVER_SUBSCRIPTIONS_REL) {
          if (!raw.items || typeof raw.items !== 'object' || Array.isArray(raw.items)) throw new Error('shape');
        } else {
          if (!Array.isArray(raw.items)) throw new Error('shape');
          for (const item of raw.items) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('shape');
            const ref = (item as { path?: unknown }).path;
            if (ref !== undefined && (typeof ref !== 'string' || !personalLibraryPaths.has(ref))) {
              warnings.push({
                code: 'unverified-library-reference', sourceRelPath: entry.relPath,
                detail: typeof ref === 'string' ? ref : 'invalid-reference',
              });
            }
          }
        }
      } catch { failure = entry.relPath === DISCOVER_SUBSCRIPTIONS_REL ? 'damaged-discover-subscriptions' : 'damaged-feishu-imports'; }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'library_reference',
        sourceIdHint: path.posix.basename(entry.relPath, '.json'), scopeKey: 'library', sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }

    const projectMetaEntryByPid = new Map<string, AccountMigrationEntry>();
    for (const entry of entries) {
      if (entry.objectKind === 'project_meta') projectMetaEntryByPid.set(entry.sourceIdHint, entry);
    }
    const projectIndexDrafts: NonNullable<AccountMigrationJournal['projectIndexes']> = [];
    const projectIndexRows = new Map<string, Array<Record<string, unknown>>>();
    const projectCidsByProject = new Map<string, Set<string>>();
    for (const entry of inventory.entries) {
      if (!PROJECT_CHAT_INDEX_REL.test(entry.relPath)) continue;
      const pid = entry.relPath.split('/')[2] ?? '';
      const meta = projectMetaEntryByPid.get(pid);
      let shape: 'array' | 'items' = 'array';
      let rows: Array<Record<string, unknown>> | null = null;
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')) as unknown;
        shape = Array.isArray(raw) ? 'array' : 'items';
        const sourceRows = Array.isArray(raw) ? raw
          : (raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : null);
        if (!sourceRows) throw new Error('shape');
        rows = sourceRows.filter((row): row is Record<string, unknown> => Boolean(row && typeof row === 'object'
          && typeof (row as { conversation_id?: unknown }).conversation_id === 'string'));
      } catch { rows = null; }
      if (!rows) {
        projectIndexDrafts.push({
          relPath: entry.relPath, projectId: pid, shape: 'array', rows: [],
          sourceSha256: hash('[]\n'), status: 'failed', reason: 'damaged-project-index',
        });
        continue;
      }
      if (!meta || meta.status !== 'pending') {
        projectIndexDrafts.push({
          relPath: entry.relPath, projectId: pid, shape, rows: [],
          sourceSha256: hash(`${JSON.stringify(shape === 'array' ? [] : { items: [] })}\n`),
          status: 'failed', reason: 'project-meta-unverified',
        });
        continue;
      }
      for (const row of rows) {
        const cid = String(row.conversation_id);
        projectIndexRows.set(`${pid}\u0000${cid}`, [...(projectIndexRows.get(`${pid}\u0000${cid}`) ?? []), row]);
        const cids = projectCidsByProject.get(cid) ?? new Set<string>();
        cids.add(pid);
        projectCidsByProject.set(cid, cids);
      }
      const expected = shape === 'array' ? rows : { items: rows };
      projectIndexDrafts.push({
        relPath: entry.relPath, projectId: pid, shape, rows: [],
        sourceSha256: hash(`${JSON.stringify(expected)}\n`), status: 'pending',
      });
    }
    const projectConversationEntryByKey = new Map<string, AccountMigrationEntry>();
    for (const entry of inventory.entries) {
      const identity = projectChatFileIdentity(entry.relPath);
      if (!identity) continue;
      const { pid, cid } = identity;
      const key = `${pid}\u0000${cid}`;
      const meta = projectMetaEntryByPid.get(pid);
      const rows = projectIndexRows.get(key) ?? [];
      let failure: string | null = null;
      if (!meta) failure = 'project-meta-unverified';
      else if (meta.status !== 'pending') failure = 'project-meta-invalid';
      else if (rows.length !== 1) failure = rows.length ? 'project-index-duplicate' : 'project-index-missing';
      else {
        const row = rows[0];
        if (typeof row.project_id === 'string' && row.project_id && row.project_id !== pid) failure = 'project-index-mismatch';
        else if (typeof row.space_id === 'string' && row.space_id) failure = 'project-space-conflict';
      }
      if (!failure) {
        try {
          const text = await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8');
          for (const line of text.split('\n')) if (line.trim()) JSON.parse(line);
        } catch { failure = 'damaged-jsonl'; }
      }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      const conversationEntry: AccountMigrationEntry = {
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'project_conversation_file',
        sourceIdHint: cid, scopeKey: pid, sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable: false } : {}),
      };
      entries.push(conversationEntry);
      projectConversationEntryByKey.set(key, conversationEntry);
    }
    for (const draft of projectIndexDrafts) {
      if (draft.status === 'failed') continue;
      const rows: Array<Record<string, unknown>> = [];
      for (const [key, candidates] of projectIndexRows) {
        const [pid] = key.split('\u0000');
        if (pid !== draft.projectId) continue;
        if (projectConversationEntryByKey.get(key)?.status !== 'pending') continue;
        rows.push(...candidates);
      }
      draft.rows = rows;
      if (!rows.length) {
        draft.status = 'failed';
        draft.reason = 'no-verified-conversations';
      }
    }

    const kstarRoot = path.join(roots.sourceRoot, scope.userId);
    const verifiedEpisodes = new Map<string, KstarEpisodeRecord>();
    for (const entry of inventory.entries) {
      const episodeId = KSTAR_EPISODE_REL.exec(entry.relPath)?.[1];
      if (entry.domain !== 'kstar' || !episodeId) continue;
      let failure: string | undefined;
      try {
        const bytes = await readVerifiedMigrationBytes(kstarRoot, entry.relPath);
        if (hash(bytes) !== entry.sha256) throw new Error('source changed after inventory');
        const record = JSON.parse(bytes.toString('utf8'));
        if (record?.ownerId !== scope.userId) failure = 'owner-mismatch';
        else verifiedEpisodes.set(episodeId, validateKstarEpisodeRecord(scope.userId, episodeId, record));
      } catch { failure = 'kstar-episode-damaged'; }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'kstar_episode',
        sourceIdHint: episodeId, scopeKey: episodeId, sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }
    for (const entry of inventory.entries) {
      const reviewId = KSTAR_REVIEW_REL.exec(entry.relPath)?.[1];
      if (entry.domain !== 'kstar' || !reviewId) continue;
      let failure: string | undefined;
      let episodeId = 'unverified';
      try {
        const bytes = await readVerifiedMigrationBytes(kstarRoot, entry.relPath);
        if (hash(bytes) !== entry.sha256) throw new Error('source changed after inventory');
        const record = JSON.parse(bytes.toString('utf8'));
        if (typeof record?.episodeId === 'string' && safeId(record.episodeId)) episodeId = record.episodeId;
        const episode = verifiedEpisodes.get(episodeId);
        if (record?.ownerId !== scope.userId) failure = 'owner-mismatch';
        else if (!episode) failure = 'kstar-review-episode-missing';
        else if (reviewId !== `ksr-${episode.id}`) failure = 'kstar-review-id-mismatch';
        else validateKstarReviewRecord(scope.userId, episode.id, record, episode.evidenceRefs);
      } catch { failure = 'kstar-review-damaged'; }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'kstar_review',
        sourceIdHint: reviewId, scopeKey: episodeId, sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }
    for (const entry of inventory.entries) {
      const envelopeId = KSTAR_ENVELOPE_REL.exec(entry.relPath)?.[1];
      if (entry.domain !== 'kstar' || !envelopeId) continue;
      let failure: string | undefined;
      try {
        const bytes = await readVerifiedMigrationBytes(kstarRoot, entry.relPath);
        if (hash(bytes) !== entry.sha256) throw new Error('source changed after inventory');
        const record = JSON.parse(bytes.toString('utf8'));
        if (record?.ownerId !== scope.userId) failure = 'owner-mismatch';
        else validateBotKstarEnvelope(scope.userId, envelopeId, record);
      } catch { failure = 'kstar-envelope-damaged'; }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'kstar_envelope',
        sourceIdHint: envelopeId, scopeKey: envelopeId, sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable: false } : {}),
      });
    }

    const shelfSource = inventory.entries.find(entry => entry.domain === 'personal_bot' && SHELF_REL.test(entry.relPath));
    const visibilitySource = inventory.entries.find(entry => entry.domain === 'personal_bot' && SHELF_VISIBILITY_REL.test(entry.relPath));
    let shelfFailure: string | null = null;
    let visibilityFailure: string | null = null;
    let shelfAgentIds: string[] = [];
    let hiddenAgentIds: string[] = [];
    if (shelfSource) {
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, shelfSource.relPath), 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('shape');
        // The owning reader treats an empty object as an absent shelf. Preserve
        // that legacy shape rather than inventing an empty versioned file.
        if (Object.keys(raw).length) {
          if (raw.version !== 1 || !Array.isArray(raw.agentIds)) throw new Error('version');
          for (const id of raw.agentIds) if (typeof id !== 'string' || !safeId(id)) throw new Error('agent-id');
          shelfAgentIds = raw.agentIds as string[];
        }
      } catch { shelfFailure = 'shelf-invalid'; }
    }
    if (visibilitySource) {
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, visibilitySource.relPath), 'utf8')) as Record<string, unknown>;
        if (!raw || typeof raw !== 'object' || Array.isArray(raw) || raw.version !== 1 || !Array.isArray(raw.hiddenAgentIds)) throw new Error('shape');
        for (const id of raw.hiddenAgentIds) if (typeof id !== 'string' || !safeId(id)) throw new Error('hidden-id');
        hiddenAgentIds = raw.hiddenAgentIds as string[];
      } catch { visibilityFailure = 'visibility-invalid'; }
    }
    // The shelf must never publish while its hidden set is corrupt: that would
    // make previously hidden assistants visible again. Treat the pair as one
    // migration family and fail both sides when either shape is unusable.
    if (shelfFailure && visibilitySource && !visibilityFailure) visibilityFailure = 'shelf-invalid';
    if (visibilityFailure && shelfSource && !shelfFailure) shelfFailure = 'visibility-invalid';
    if (shelfSource) {
      if (shelfFailure) warnings.push({ code: 'identity-mismatch', sourceRelPath: shelfSource.relPath, detail: shelfFailure });
      entries.push({
        sourceRelPath: shelfSource.relPath, targetRelPath: shelfSource.relPath, objectKind: 'personal_bot_shelf',
        sourceIdHint: 'assistant-shelf', scopeKey: 'shelf', sourceSha256: shelfSource.sha256!,
        status: shelfFailure ? 'failed' : 'pending',
        ...(shelfFailure ? { reason: shelfFailure, retryable: false } : {}),
      });
    }
    if (visibilitySource) {
      if (visibilityFailure) warnings.push({ code: 'identity-mismatch', sourceRelPath: visibilitySource.relPath, detail: visibilityFailure });
      entries.push({
        sourceRelPath: visibilitySource.relPath, targetRelPath: visibilitySource.relPath, objectKind: 'personal_bot_shelf_visibility',
        sourceIdHint: 'assistant-shelf-visibility', scopeKey: 'shelf', sourceSha256: visibilitySource.sha256!,
        status: visibilityFailure ? 'failed' : 'pending',
        ...(visibilityFailure ? { reason: visibilityFailure, retryable: false } : {}),
      });
    }

    for (const entry of inventory.entries) {
      const match = PENDING_RESULT_REL.exec(entry.relPath);
      if (!match) {
        if (entry.domain === 'result_outbox') pendingDomains.add('result_outbox');
        continue;
      }
      const executionId = match[1];
      let failure: string | null = null;
      let retryable = false;
      let taskId = '';
      try {
        const raw = JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8'));
        const record = validatePendingResultDeliveryRecord(scope.userId, executionId, raw);
        taskId = record.taskId;
        const task = taskBindings.get(record.taskId);
        const session = sessionBindings.get(record.sessionId);
        // This is the reconciler's exactTaskBinding contract, including its
        // refusal of group-chat tasks. A missing executionId is not a wildcard.
        if (!task) failure = 'task-parent-unverified';
        else if (task.executionKind === 'group-chat') failure = 'group-chat-unsupported';
        else if (task.executionId !== record.executionId) failure = 'execution-mismatch';
        else if (task.sessionId !== record.sessionId) failure = 'session-mismatch';
        else if (task.conversationId !== record.conversationId) failure = 'conversation-mismatch';
        else if (task.agentId !== record.agentId) failure = 'agent-mismatch';
        else if (!session) failure = 'session-parent-unverified';
        else if (record.schemaVersion === 2
          && (session.conversationId !== record.conversationId || session.agentId !== record.agentId)) {
          failure = 'session-binding-mismatch';
        } else if (record.schemaVersion === 2 && session.lifecycleState !== 'active') {
          failure = 'session-inactive';
        }
        const sourceScope = failure ? { rows: [], unsafe: false } : await readCanonicalConversationRows(roots.sourceRoot, scope.userId, record.conversationId);
        const targetScope = failure ? { rows: [], unsafe: false } : await readCanonicalConversationRows(roots.targetRoot, scope.userId, record.conversationId);
        if (!failure && (sourceScope.unsafe || sourceScope.rows.length !== 1)) failure = 'conversation-scope-unverified';
        if (!failure && (targetScope.unsafe || targetScope.rows.length !== 1)) { failure = 'target-conversation-unverified'; retryable = true; }
        const sourceRow = sourceScope.rows[0];
        const targetRow = targetScope.rows[0];
        if (!failure && typeof sourceRow.deleted_at === 'string' && sourceRow.deleted_at.length) failure = 'conversation-deleted';
        if (!failure && typeof targetRow.deleted_at === 'string' && targetRow.deleted_at.length) {
          failure = 'target-conversation-deleted';
          retryable = true;
        }
        if (!failure && (sourceRow.space_id ?? null) !== (task?.spaceId ?? null)) failure = 'space-unverified';
        if (!failure && (targetRow.space_id ?? null) !== (sourceRow.space_id ?? null)) failure = 'target-space-unverified';
        // Task records do not carry a project identity. A project-bound
        // conversation cannot be proven from the task alone, so it stays out.
        if (!failure && (sourceRow.project_id ?? null) !== null) failure = 'project-unverified';
        if (!failure && (targetRow.project_id ?? null) !== null) failure = 'target-project-unverified';
        if (!failure && record.schemaVersion === 2) {
          if (sourceRow._cogseed_result_generation !== record.destinationGeneration) failure = 'generation-unverified';
          else if (targetRow._cogseed_result_generation !== record.destinationGeneration) { failure = 'target-generation-unverified'; retryable = true; }
        }

      } catch { failure = 'outbox-invalid'; }
      if (failure) warnings.push({ code: 'identity-mismatch', sourceRelPath: entry.relPath, detail: failure });
      entries.push({
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'pending_result_delivery',
        sourceIdHint: executionId, scopeKey: taskId || executionId, sourceSha256: entry.sha256!,
        status: failure ? 'failed' : 'pending',
        ...(failure ? { reason: failure, retryable } : {}),
      });
    }

    const { rows: indexSource, malformed } = await readIndexRows(scope, roots);
    if (malformed) warnings.push({ code: 'unconfirmed-conversation', detail: 'chats index is not an array' });
    const byConversation = new Map<string, Array<Record<string, unknown>>>();
    for (const row of indexSource) {
      const cid = typeof row.conversation_id === 'string' ? row.conversation_id : '';
      if (!cid) continue;
      const rows = byConversation.get(cid) ?? [];
      rows.push(row);
      byConversation.set(cid, rows);
    }
    const conversationEntryByCid = new Map<string, AccountMigrationEntry>();
    for (const entry of inventory.entries) {
      const match = CONVERSATION_FILE.exec(entry.relPath);
      if (!match) continue;
      const cid = match[1];
      const rows = byConversation.get(cid) ?? [];
      const scopes = new Set(rows.map(row => JSON.stringify([row.space_id ?? null, row.project_id ?? null])));
      if (rows.length !== 1 || scopes.size !== 1) {
        warnings.push({
          code: rows.length ? 'same-id-across-spaces' : 'unconfirmed-conversation',
          sourceRelPath: entry.relPath,
          detail: rows.length ? 'conversation id has multiple index scopes' : 'conversation id has no index row',
        });
        const conflictEntry: AccountMigrationEntry = {
          sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'conversation_file',
          sourceIdHint: cid, scopeKey: 'unconfirmed', sourceSha256: entry.sha256!,
          status: 'conflict', reason: rows.length ? 'same-id-across-spaces' : 'unconfirmed-conversation', retryable: true,
        };
        entries.push(conflictEntry);
        conversationEntryByCid.set(cid, conflictEntry);
        continue;
      }
      const row = rows[0];
      let damaged = false;
      try {
        const text = await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8');
        for (const line of text.split('\n')) if (line.trim()) JSON.parse(line);
      } catch {
        damaged = true;
        warnings.push({ code: 'damaged-jsonl', sourceRelPath: entry.relPath, detail: 'conversation jsonl contains an invalid record' });
      }
      const conversationEntry: AccountMigrationEntry = {
        sourceRelPath: entry.relPath, targetRelPath: entry.relPath, objectKind: 'conversation_file',
        sourceIdHint: cid, scopeKey: JSON.stringify([row.space_id ?? null, row.project_id ?? null]),
        sourceSha256: entry.sha256!, status: damaged ? 'failed' : 'pending', ...(damaged ? { reason: 'damaged-jsonl', retryable: true } : {}),
      };
      entries.push(conversationEntry);
      conversationEntryByCid.set(cid, conversationEntry);
      if (!damaged) indexRows.push(row);
    }
    // Attachments are published only when the canonical global index and the
    // conversation file together prove a unique owner. Global, project and
    // space pools have different canonical targets; ambiguous cross-space or
    // cross-project ownership is a deferred per-file record, never a guess.
    const spaceConversationEntryByKey = new Map<string, AccountMigrationEntry>();
    const spaceCidsBySpace = new Map<string, Set<string>>();
    for (const entry of entries) {
      if (entry.objectKind !== 'space_conversation_file') continue;
      spaceConversationEntryByKey.set(`${entry.scopeKey}\u0000${entry.sourceIdHint}`, entry);
    }
    for (const draft of spaceIndexDrafts) {
      for (const row of draft.rows) {
        const cid = typeof row.conversation_id === 'string' ? row.conversation_id : '';
        if (!cid) continue;
        const sids = spaceCidsBySpace.get(cid) ?? new Set<string>();
        sids.add(draft.spaceId);
        spaceCidsBySpace.set(cid, sids);
      }
    }
    const classifyAttachment = (relPath: string): AttachmentPlan => {
      const project = projectAttachmentIdentity(relPath);
      if (project) {
        const pathFailure = attachmentPathReason(project.cid, project.name);
        if (pathFailure) return { owner: 'project', ownerId: project.pid, targetRelPath: relPath, failure: pathFailure };
        const parent = projectConversationEntryByKey.get(`${project.pid}\u0000${project.cid}`);
        const ownerConflict = spaceClaimedCids.has(project.cid)
          || (byConversation.get(project.cid) ?? []).some(row => (row.space_id ?? null) !== null);
        const failure = ownerConflict ? 'attachment-owner-ambiguous'
          : !parent ? 'attachment-project-unverified'
            : parent.status !== 'pending' ? 'attachment-parent-conversation-invalid' : null;
        return {
          owner: 'project', ownerId: project.pid,
          targetRelPath: projectAttachmentRel(project.pid, project.cid, project.name), failure,
        };
      }
      const space = spaceAttachmentIdentity(relPath);
      if (space) {
        const pathFailure = attachmentPathReason(space.cid, space.name);
        const sid = spaceDirIds.get(space.dir);
        const ownerConflict = (projectCidsByProject.get(space.cid)?.size ?? 0) > 0
          || (byConversation.get(space.cid) ?? []).some(row => (row.project_id ?? null) !== null)
          || (spaceClaimDirsByCid.get(space.cid)?.size ?? 0) > 1;
        const parent = sid ? spaceConversationEntryByKey.get(`${sid}\u0000${space.cid}`) : null;
        const failure = pathFailure || (!sid ? 'space-marker-unverified'
          : ownerConflict ? 'same-id-across-spaces'
            : !parent ? 'attachment-space-unverified'
              : parent.status !== 'pending' ? 'attachment-parent-conversation-invalid' : null);
        return {
          owner: 'space', ownerId: sid ?? 'unverified',
          targetRelPath: globalAttachmentRel(space.cid, space.name), failure,
        };
      }
      const identity = attachmentFileIdentity(relPath);
      if (!identity) return { owner: 'global', targetRelPath: relPath, failure: 'attachment-path-unverified' };
      const pathFailure = attachmentPathReason(identity.cid, identity.name);
      if (pathFailure) return { owner: 'global', targetRelPath: relPath, failure: pathFailure };
      const rows = byConversation.get(identity.cid) ?? [];
      const spaceSids = spaceCidsBySpace.get(identity.cid) ?? new Set<string>();
      const projectPids = projectCidsByProject.get(identity.cid) ?? new Set<string>();
      let failure: string | null = null;
      let owner: 'global' | 'space' | 'project' = 'global';
      let ownerId: string | undefined;
      const spaceClaims = spaceClaimDirsByCid.get(identity.cid)?.size ?? 0;
      if (spaceClaims > 1 || projectPids.size > 1 || (spaceClaims > 0 && projectPids.size > 0)) {
        failure = 'attachment-owner-ambiguous';
      } else if (spaceClaimedCids.has(identity.cid) && spaceSids.size === 0 && projectPids.size === 0) {
        failure = 'attachment-space-unverified';
      } else if (rows.length > 1) {
        failure = 'attachment-conversation-ambiguous';
      } else {
        const row = rows[0];
        const rowSpace = row ? (row.space_id ?? null) : null;
        const rowProject = row ? (row.project_id ?? null) : null;
        if (rowSpace !== null) {
          owner = 'space';
          ownerId = String(rowSpace);
          if (spaceSids.size > 0 && !spaceSids.has(ownerId)) failure = 'attachment-owner-ambiguous';
          else if (projectPids.size > 0) failure = 'attachment-owner-ambiguous';
        } else if (rowProject !== null) {
          owner = 'project';
          ownerId = String(rowProject);
          if (projectPids.size > 0 && !projectPids.has(ownerId)) failure = 'attachment-owner-ambiguous';
          else if (spaceSids.size > 0) failure = 'attachment-owner-ambiguous';
        } else if (row && spaceSids.size > 0 && projectPids.size === 0) {
          failure = 'attachment-space-unverified';
        } else if (row && projectPids.size > 0 && spaceSids.size === 0) {
          failure = 'attachment-project-unverified';
        } else if (row && (spaceSids.size > 0 || projectPids.size > 0)) {
          failure = 'attachment-owner-ambiguous';
        } else if (spaceSids.size === 1) {
          owner = 'space';
          ownerId = [...spaceSids][0];
        } else if (projectPids.size === 1) {
          owner = 'project';
          ownerId = [...projectPids][0];
        } else if (!row) {
          failure = 'attachment-parent-conversation-unverified';
        }
        if (!failure) {
          const parent = owner === 'space'
            ? spaceConversationEntryByKey.get(`${ownerId}\u0000${identity.cid}`)
            : owner === 'project'
              ? projectConversationEntryByKey.get(`${ownerId}\u0000${identity.cid}`)
              : conversationEntryByCid.get(identity.cid);
          if (!parent) failure = owner === 'space' ? 'attachment-space-unverified'
            : owner === 'project' ? 'attachment-project-unverified'
              : 'attachment-parent-conversation-unverified';
          else if (parent.status !== 'pending') failure = 'attachment-parent-conversation-invalid';
        }
      }
      return {
        owner, ...(ownerId ? { ownerId } : {}),
        targetRelPath: owner === 'project' && ownerId
          ? projectAttachmentRel(ownerId, identity.cid, identity.name)
          : globalAttachmentRel(identity.cid, identity.name),
        failure,
      };
    };
    for (const entry of inventory.entries) {
      const isGlobal = entry.domain === 'attachments';
      const isProject = entry.domain === 'projects' && entry.relPath.includes('/chat_attachments/');
      const isSpace = entry.domain === 'spaces' && entry.relPath.includes('/chat_attachments/');
      if (!isGlobal && !isProject && !isSpace) continue;
      const plan = classifyAttachment(entry.relPath);
      const defer = plan.failure;
      if (defer) {
        const unconfirmed = defer === 'attachment-parent-conversation-unverified'
          || defer === 'attachment-parent-conversation-invalid'
          || defer === 'attachment-owner-ambiguous'
          || defer === 'attachment-conversation-ambiguous'
          || defer === 'same-id-across-spaces'
          || defer === 'space-marker-unverified';
        warnings.push({
          code: unconfirmed ? 'unconfirmed-attachment' : 'unsupported-attachment',
          sourceRelPath: entry.relPath,
          detail: defer,
        });
      }
      const identity = attachmentFileIdentity(entry.relPath)
        ?? projectAttachmentIdentity(entry.relPath)
        ?? spaceAttachmentIdentity(entry.relPath);
      const cid = identity && 'cid' in identity ? identity.cid : '';
      const name = identity && 'name' in identity ? identity.name : '';
      entries.push({
        sourceRelPath: entry.relPath,
        targetRelPath: defer ? entry.relPath : plan.targetRelPath,
        objectKind: 'attachment',
        sourceIdHint: identity ? `${cid}/${name}` : entry.relPath,
        scopeKey: cid || 'unverified',
        ...(defer ? {} : {
          attachmentOwner: plan.owner,
          ...(plan.ownerId ? { attachmentOwnerId: plan.ownerId } : {}),
        }),
        sourceSha256: entry.sha256!,
        status: 'pending',
        ...(defer ? { reason: defer, retryable: false } : {}),
      });
    }
    for (const entry of configEntries) {
      let damaged = false;
      try { JSON.parse(await fsp.readFile(path.join(roots.sourceRoot, scope.userId, entry.relPath), 'utf8')); }
      catch { damaged = true; }
      entries.push({
        sourceRelPath: entry.relPath,
        targetRelPath: 'cloud/config/preferences.json',
        objectKind: 'account_config',
        sourceIdHint: 'account_preferences',
        scopeKey: 'account',
        sourceSha256: entry.sha256!,
        status: damaged ? 'failed' : 'pending',
        ...(damaged ? { reason: 'damaged-config', retryable: false } : {}),
      });
    }
    const shelfReferences = [...new Set([...shelfAgentIds, ...hiddenAgentIds])].map((agentId) => {
      const agent = entries.find(entry => entry.objectKind === 'agent' && entry.sourceIdHint === agentId);
      return {
        agentId,
        status: !agent ? 'unverified-missing' as const
          : agent.status === 'failed' ? 'unverified-failed' as const : 'verified-user' as const,
        hidden: hiddenAgentIds.includes(agentId),
        sourceRelPath: hiddenAgentIds.includes(agentId) && visibilitySource
          ? visibilitySource.relPath
          : shelfSource?.relPath ?? visibilitySource?.relPath ?? '',
      };
    });
    for (const ref of shelfReferences) {
      if (ref.status !== 'verified-user') {
        warnings.push({
          code: 'unverified-shelf-reference',
          sourceRelPath: ref.sourceRelPath,
          detail: `${ref.agentId}:${ref.status}${ref.hidden ? ':hidden' : ''}`,
        });
      }
      // Hidden tombstones are never discarded and never turn an unknown id
      // into an Agent definition or a permission grant.
    }

    const now = nowOf(options.now);
    const journal: AccountMigrationJournal = {
      schemaVersion: 1, scope, phase: 'preview', entries, warnings,
      pendingDomains: [...pendingDomains].sort(),
      index: indexRows.length ? {
        relPath: 'cloud/chats/_index.json', rows: indexRows, sourceSha256: hash(`${JSON.stringify(indexRows)}\n`), status: 'pending',
      } : null,
      spaceIndexes: spaceIndexDrafts,
      projectIndexes: projectIndexDrafts,
      shelfReferences,
      complete: false, createdAt: now, updatedAt: now,
    };
    await writeJournalUnlocked(scope, roots, journal);
    return journal;
  });
}

async function verifyKstarEntry(scope: AccountMigrationScope, root: string, entry: AccountMigrationEntry, bytes: Buffer): Promise<string | null> {
  try {
    const record = JSON.parse(bytes.toString('utf8'));
    if (entry.objectKind === 'kstar_episode') {
      validateKstarEpisodeRecord(scope.userId, entry.sourceIdHint, record);
    } else if (entry.objectKind === 'kstar_envelope') {
      validateBotKstarEnvelope(scope.userId, entry.sourceIdHint, record);
    } else {
      if (!safeId(entry.scopeKey) || entry.sourceIdHint !== `ksr-${entry.scopeKey}`) return 'target-kstar-episode-mismatch';
      const episodeBytes = await readVerifiedMigrationBytes(root, `cloud/kstar/episodes/${entry.scopeKey}.json`);
      const episode = validateKstarEpisodeRecord(scope.userId, entry.scopeKey, JSON.parse(episodeBytes.toString('utf8')));
      validateKstarReviewRecord(scope.userId, episode.id, record, episode.evidenceRefs);
    }
    return null;
  } catch {
    return 'target-kstar-damaged';
  }
}

async function verifyEntry(
  scope: AccountMigrationScope,
  sourceRoot: string,
  root: string,
  entry: AccountMigrationEntry,
  entries: AccountMigrationEntry[],
): Promise<void> {
  const target = path.join(root, entry.targetRelPath);
  if (entry.objectKind === 'library_file' || entry.objectKind === 'space_library_file') {
    try {
      if (!await safeRegularPath(root, target)) throw new Error('unverified target');
      const digest = await hashFileStream(target);
      if (digest !== entry.sourceSha256) {
        entry.status = 'failed';
        entry.reason = 'target-hash-mismatch';
        entry.retryable = true;
      } else {
        entry.targetSha256 = digest;
      }
    } catch {
      entry.status = 'failed';
      entry.reason = 'target-unreadable';
      entry.retryable = true;
    }
    return;
  }
  if (entry.objectKind === 'attachment') {
    try {
      if (!await safeRegularPath(root, target)) throw new Error('unverified target');
      const parent = attachmentParentEntry(entry, entries);
      const parentTarget = parent ? path.join(root, parent.targetRelPath) : '';
      if (!parent || !await safeRegularPath(root, parentTarget)
        || await hashFileStream(parentTarget) !== parent.sourceSha256) {
        entry.status = 'failed';
        entry.reason = 'target-parent-unverified';
        entry.retryable = true;
        return;
      }
      const digest = await hashFileStream(target);
      if (digest !== entry.sourceSha256) {
        entry.status = 'failed';
        entry.reason = 'target-hash-mismatch';
        entry.retryable = true;
      } else {
        entry.targetSha256 = digest;
      }
    } catch {
      entry.status = 'failed';
      entry.reason = 'target-unreadable';
      entry.retryable = true;
    }
    return;
  }
  let observation: MigrationObservationStream | undefined;
  if (entry.objectKind === 'kstar_observation_log') {
    // An append after a crash must not let a stale snapshot pass cutover.
    const source = await readVerifiedMigrationBytes(sourceRoot, entry.sourceRelPath);
    if (hash(source) !== entry.sourceSha256) throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
    observation = await verifiedObservationSource(sourceRoot, scope.userId, entry, source);
  }
  try {
    const isKstar = entry.objectKind === 'kstar_episode' || entry.objectKind === 'kstar_review' || entry.objectKind === 'kstar_envelope';
    const bytes = isKstar || observation ? await readVerifiedMigrationBytes(root, entry.targetRelPath) : await fsp.readFile(target);
    const digest = hash(bytes);
    if (digest !== (observation ? entry.targetSha256 : entry.sourceSha256)) {
      entry.status = 'failed';
      entry.reason = 'target-hash-mismatch';
      entry.retryable = true;
    } else {
      entry.targetSha256 = digest;
      if (observation) {
        if (!matchesObservationStream(entry.sourceIdHint, observation, bytes)
          || !await observationBindingMatches(root, scope.userId, entry.sourceIdHint, observation)) {
          entry.status = 'failed';
          entry.reason = 'target-kstar-damaged';
          entry.retryable = true;
        }
      }
      if (isKstar) {
        const kstarFailure = await verifyKstarEntry(scope, root, entry, bytes);
        if (kstarFailure) {
          entry.status = 'failed';
          entry.reason = kstarFailure;
          entry.retryable = true;
        }
      }
    }
  } catch {
    entry.status = 'failed';
    entry.reason = 'target-unreadable';
    entry.retryable = true;
  }
}

/** Publish complete bytes in one step. A pre-existing record is a
 * conflict and is handled by the caller without replacing its bytes. */
async function publishExclusiveBytes(target: string, bytes: Buffer): Promise<void> {
  const temporary = `${target}.${randomUUID()}.tmp`;
  try {
    await fsp.writeFile(temporary, bytes, { flag: 'wx', mode: 0o600 });
    await fsp.link(temporary, target);
  } finally {
    await fsp.rm(temporary, { force: true }).catch(() => {});
  }
}

/** Explicit retry checkpoint for failures that can be retried against the same
 * isolated target (for example a target conflict removed by the operator).
 * Damaged source records are not silently copied: only target-side failures
 * return to pending; source changes still require a fresh preview. */
export async function retryAccountMigrationFiles(options: ImportAccountMigrationFilesOptions): Promise<AccountMigrationJournal> {
  const scope = options.scope;
  const roots = await prepareRoots(scope, options.authorizedSourceRoot, options.authorizedTargetRoot);
  return withMigrationLock(roots, async () => {
    const journal = await readJournalUnlocked(scope, roots);
    if (!journal) throw new AccountMigrationError('E_MIGRATION_JOURNAL_MISSING');
    if (journal.complete) return journal;
    for (const entry of journal.entries) {
      if ((entry.status === 'conflict' || entry.status === 'failed') && entry.retryable
        && ['target-conflict', 'target-unreadable', 'target-hash-mismatch', 'target-alias', 'parent-not-migrated',
          'target-parent-unverified', 'personal-bot-rule-asset-unverified',
          'target-conversation-unverified', 'target-conversation-deleted', 'target-space-unverified',
          'target-project-unverified', 'target-generation-unverified', 'target-generation-changed',
          'target-task-unverified', 'target-task-binding-mismatch', 'target-session-unverified',
          'target-session-binding-mismatch', 'target-session-inactive', 'target-kstar-damaged',
          'target-kstar-owner-mismatch', 'target-kstar-id-mismatch', 'target-kstar-episode-mismatch',
          'target-kstar-episode-unverified'].includes(entry.reason ?? '')) {
        entry.status = 'pending';
        delete entry.reason;
        delete entry.targetSha256;
      }
    }
    if (journal.index && journal.index.status !== 'pending') {
      journal.index.status = 'pending';
      delete journal.index.reason;
      delete journal.index.targetSha256;
    }
    for (const si of journal.spaceIndexes ?? []) {
      if (si.status !== 'pending') {
        si.status = 'pending';
        delete si.reason;
        delete si.targetSha256;
      }
    }
    for (const pi of journal.projectIndexes ?? []) {
      if (pi.status !== 'pending') {
        pi.status = 'pending';
        delete pi.reason;
        delete pi.targetSha256;
      }
    }
    journal.phase = 'write';
    journal.updatedAt = nowOf();
    await writeJournalUnlocked(scope, roots, journal);
    return journal;
  });
}

function runtimeEntryId(entry: AccountMigrationEntry): string {
  return path.posix.basename(entry.sourceRelPath).replace(/\.(json|jsonl)$/, '');
}

function entryRank(entry: AccountMigrationEntry): number {
  if (entry.objectKind === 'kstar_episode' || entry.objectKind === 'kstar_envelope') return 0;
  if (entry.objectKind === 'kstar_review') return 1;
  if (entry.objectKind === 'runtime_session' || entry.objectKind === 'space_meta'
    || entry.objectKind === 'project_meta' || entry.objectKind === 'cognition_store'
    || entry.objectKind === 'agent' || entry.objectKind === 'account_config'
    || entry.objectKind === 'conversation_file' || entry.objectKind === 'space_conversation_file'
    || entry.objectKind === 'personal_bot_shelf_visibility' || entry.objectKind === 'legacy_ability_asset') return 0;
  if (entry.objectKind === 'runtime_task' || entry.objectKind === 'space_marker'
    || entry.objectKind === 'project_conversation_file' || entry.objectKind === 'cognition_version_stream'
    || entry.objectKind === 'personal_bot_shelf') return 1;
  if (entry.objectKind === 'kstar_requirement_history' && entry.scopeKey === 'requirements') return 3;
  if (entry.objectKind === 'kstar_requirement_history' && entry.scopeKey === 'task-states') return 4;
  if (entry.objectKind === 'legacy_conversation_session' && !entry.sourceRelPath.endsWith('.jsonl')) return 3;
  return 2;
}

function parentRelFor(entry: AccountMigrationEntry, entries: AccountMigrationEntry[]): string | null {
  if (entry.objectKind === 'legacy_recall_ledger' && entry.scopeKey === 'ability-asset-audit') {
    return entries.find(row => row.objectKind === 'legacy_ability_asset' && row.sourceIdHint === entry.sourceIdHint)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'runtime_task_projection') {
    return entries.find(row => row.objectKind === 'runtime_task' && row.sourceIdHint === entry.sourceIdHint)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'kstar_extraction_history') {
    return entries.find(row => row.objectKind === 'kstar_review' && row.scopeKey === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'legacy_conversation_session') {
    if (!entry.sourceRelPath.endsWith('.jsonl')) return `cloud/sessions/${entry.sourceIdHint}.jsonl`;
    const conversations = entries.filter(row => ['conversation_file', 'space_conversation_file', 'project_conversation_file']
      .includes(row.objectKind) && row.sourceIdHint === entry.scopeKey);
    if (conversations.length !== 1 || conversations[0].objectKind === 'project_conversation_file') return null;
    return conversations[0].sourceRelPath;
  }
  if (entry.objectKind === 'personal_bot_rules') {
    return entries.find(row => row.objectKind === 'agent'
      && row.sourceRelPath === `cloud/agents/${entry.sourceIdHint}/agent.json`)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'legacy_ability_version') {
    return entries.find(row => row.objectKind === 'legacy_ability_asset' && row.sourceIdHint === entry.sourceIdHint)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'runtime_task') {
    return entries.find(row => row.objectKind === 'runtime_session'
      && runtimeEntryId(row) === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'space_marker') {
    return entries.find(row => row.objectKind === 'space_meta'
      && path.posix.basename(row.sourceRelPath, '.json') === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'runtime_task_events' || entry.objectKind === 'kstar_observation_log') {
    return entries.find(row => row.objectKind === 'runtime_task'
      && runtimeEntryId(row) === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'runtime_request_claim') {
    return entries.find(row => row.objectKind === 'runtime_task'
      && runtimeEntryId(row) === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'personal_bot_shelf') {
    return entries.find(row => row.objectKind === 'personal_bot_shelf_visibility')?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'pending_result_delivery') {
    return entries.find(row => row.objectKind === 'runtime_task' && row.sourceIdHint === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'kstar_review') {
    return entries.find(row => row.objectKind === 'kstar_episode' && row.sourceIdHint === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'project_conversation_file') {
    return entries.find(row => row.objectKind === 'project_meta' && row.sourceIdHint === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'space_library_file') {
    return entries.find(row => row.objectKind === 'space_marker' && row.scopeKey === entry.scopeKey)?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'cognition_version_stream') {
    return entries.find(row => row.objectKind === 'cognition_store')?.sourceRelPath ?? null;
  }
  if (entry.objectKind === 'attachment') {
    return attachmentParentEntry(entry, entries)?.sourceRelPath ?? null;
  }
  return null;
}

export async function importAccountMigrationFiles(options: ImportAccountMigrationFilesOptions): Promise<AccountMigrationJournal> {
  const scope = options.scope;
  const roots = await prepareRoots(scope, options.authorizedSourceRoot, options.authorizedTargetRoot);
  return withMigrationLock(roots, async () => {
    await assertClassicFileSource(roots);
    const journal = await readJournalUnlocked(scope, roots);
    if (!journal) throw new AccountMigrationError('E_MIGRATION_JOURNAL_MISSING');
    if (journal.phase === 'verify' && journal.complete) return journal;
    if (journal.phase === 'verify' && journal.index?.status === 'written') {
      // A crash may have published a stale index before verification finished.
      // Rebuild it only from files verified in this pass.
      journal.index.status = 'pending';
      delete journal.index.reason;
    }
    const sourceRoot = path.join(roots.sourceRoot, scope.userId);
    const targetRoot = path.join(roots.targetRoot, scope.userId);
    let written = 0;
    const ordered = [...journal.entries].sort((a, b) => entryRank(a) - entryRank(b));
    for (const entry of ordered) {
      if (entry.status !== 'pending') continue;
      if (entry.reason) {
        // Deferred preview record: ownership/layout was not confirmed, so the
        // importer must never copy it by directory-name guess. It stays visible
        // in the journal and requires a fresh preview after the source is fixed.
        continue;
      }
      const source = path.join(sourceRoot, entry.sourceRelPath);
      const target = path.join(targetRoot, entry.targetRelPath);
      if (!within(sourceRoot, source) || !within(targetRoot, target)) throw new AccountMigrationError('E_MIGRATION_PATH_OUTSIDE_ROOT');
      const isAttachment = entry.objectKind === 'attachment';
      const isAssetAudit = entry.objectKind === 'legacy_recall_ledger' && entry.scopeKey === 'ability-asset-audit';
      const requiresVerifiedParent = isAttachment || entry.objectKind === 'legacy_ability_version'
        || entry.objectKind === 'personal_bot_rules' || entry.objectKind === 'legacy_conversation_session'
        || entry.objectKind === 'kstar_extraction_history' || entry.objectKind === 'runtime_task_projection'
        || entry.objectKind === 'kstar_observation_log' || isAssetAudit;
      const isStreamed = isAttachment || entry.objectKind === 'library_file' || entry.objectKind === 'space_library_file';
      const parentRel = parentRelFor(entry, journal.entries);
      if (requiresVerifiedParent && !parentRel) {
        entry.status = 'failed';
        entry.reason = 'parent-not-migrated';
        entry.retryable = false;
        journal.updatedAt = nowOf();
        journal.phase = 'write';
        await writeJournalUnlocked(scope, roots, journal);
        continue;
      }
      if (parentRel) {
        const parent = journal.entries.find(row => row.sourceRelPath === parentRel);
        if (!parent || parent.reason || (parent.status !== 'written' && parent.status !== 'skipped')) {
          entry.status = 'failed';
          entry.reason = 'parent-not-migrated';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (requiresVerifiedParent) {
        // Re-prove the parent bytes in case the target changed after its copy step.
        const parent = parentRel ? journal.entries.find(row => row.sourceRelPath === parentRel) : null;
        if (!await targetEntryMatches(roots.targetRoot, scope.userId, parent ?? undefined)) {
          entry.status = 'failed';
          entry.reason = 'target-parent-unverified';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (isAssetAudit && parentRel) {
        const asset = JSON.parse((await readVerifiedMigrationBytes(targetRoot, parentRel)).toString('utf8'));
        if (asset.status === 'purged') {
          entry.reason = 'legacy-purged-asset-audit-deferred';
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (isStreamed && !await safeRegularPath(sourceRoot, source)) {
        throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
      }
      const isKstar = entry.objectKind === 'kstar_episode' || entry.objectKind === 'kstar_review' || entry.objectKind === 'kstar_envelope';
      let bytes: Buffer | null = null;
      let digest = entry.sourceSha256;
      if (!isStreamed) {
        const verifySource = isKstar || entry.objectKind === 'legacy_ability_asset' || requiresVerifiedParent
          || Boolean(supplementIdentity(entry.sourceRelPath));
        bytes = verifySource
          ? await readVerifiedMigrationBytes(roots.sourceRoot, path.join(scope.userId, entry.sourceRelPath))
          : await fsp.readFile(source);
        digest = hash(bytes);
        if (digest !== entry.sourceSha256) throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
      }
      let observation: MigrationObservationStream | undefined;
      if (entry.objectKind === 'kstar_observation_log') {
        observation = await verifiedObservationSource(sourceRoot, scope.userId, entry, bytes!);
        if (!await observationBindingMatches(targetRoot, scope.userId, entry.sourceIdHint, observation)) {
          entry.status = 'failed';
          entry.reason = 'target-parent-unverified';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
        bytes = observation.bytes;
        digest = hash(bytes);
      }
      const libraries = supplementIdentity(entry.sourceRelPath)
        ? await validateSupplement(scope.userId, sourceRoot, entry, bytes!) : [];
      if (entry.objectKind === 'runtime_agent_session_mapping') {
        const mapping = validateRuntimeAgentMapping(scope.userId, entry, JSON.parse(bytes!.toString('utf8')));
        const parent = journal.entries.find(row => row.objectKind === 'runtime_session' && row.sourceIdHint === mapping.sessionId);
        const session = parent && await targetEntryMatches(roots.targetRoot, scope.userId, parent)
          ? JSON.parse((await readVerifiedMigrationBytes(targetRoot, parent.targetRelPath)).toString('utf8')) : null;
        if (!session || session.sessionKind !== 'member' || session.conversationId !== mapping.conversationId
          || session.agentId !== mapping.agentId || session.actorId !== mapping.agentId) {
          entry.status = 'failed';
          entry.reason = 'target-parent-unverified';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (entry.objectKind === 'kstar_requirement_history') {
        const record = validateKstarHistoryEntry(scope.userId, entry, JSON.parse(bytes!.toString('utf8')));
        const conversations = journal.entries.filter(row => row.sourceIdHint === record.conversationId
          && ['conversation_file', 'space_conversation_file', 'project_conversation_file'].includes(row.objectKind));
        const taskIds = 'taskId' in record ? [record.taskId]
          : 'currentTaskId' in record && record.currentTaskId ? [record.currentTaskId] : [];
        const requirements = entry.scopeKey === 'task-states' && 'currentRequirementId' in record && record.currentRequirementId
          ? [record.currentRequirementId] : [];
        const related = [...taskIds.map(id => ({ id, scopeKey: 'tasks' })),
          ...requirements.map(id => ({ id, scopeKey: 'requirements' }))];
        const parents = related.map(({ id, scopeKey }) => journal.entries.find(row =>
          row.objectKind === 'kstar_requirement_history' && row.sourceIdHint === id && row.scopeKey === scopeKey));
        const verifiedParents = await Promise.all(parents.map(async parent => {
          if (!parent || !await targetEntryMatches(roots.targetRoot, scope.userId, parent)) return false;
          const parentBytes = await readVerifiedMigrationBytes(targetRoot, parent.targetRelPath);
          const parentRecord = validateKstarHistoryEntry(scope.userId, parent, JSON.parse(parentBytes.toString('utf8')));
          return parentRecord.conversationId === record.conversationId;
        }));
        if (conversations.length !== 1 || !await targetEntryMatches(roots.targetRoot, scope.userId, conversations[0])
          || verifiedParents.some(ok => !ok)) {
          entry.status = 'failed';
          entry.reason = 'target-parent-unverified';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      for (const library of libraries) {
        const directory = path.join(targetRoot, LIBRARY_ROOT_PREFIX, library);
        await assertNoSymlinkComponents(roots.targetRoot, directory);
        await fsp.mkdir(directory, { recursive: true });
        await assertNoSymlinkComponents(roots.targetRoot, directory);
      }
      if (entry.objectKind === 'personal_bot_rules') {
        const failure = await verifyPersonalBotRuleTargets(roots.targetRoot, scope.userId, entry, bytes!, journal.entries);
        if (failure) {
          entry.status = 'failed';
          entry.reason = failure;
          entry.retryable = failure === 'personal-bot-rule-asset-unverified';
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (isKstar) {
        const failure = await verifyKstarEntry(scope, targetRoot, entry, bytes!);
        const parent = journal.entries.find(row => row.sourceRelPath === parentRel);
        const parentBytes = entry.objectKind === 'kstar_review' && parent
          ? await readVerifiedMigrationBytes(targetRoot, parent.targetRelPath).catch(() => null)
          : null;
        if (failure || (entry.objectKind === 'kstar_review' && (!parentBytes || hash(parentBytes) !== parent?.sourceSha256))) {
          entry.status = 'failed';
          entry.reason = failure || 'target-kstar-episode-unverified';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      if (entry.objectKind === 'pending_result_delivery') {
        const execution = PENDING_RESULT_REL.exec(entry.sourceRelPath)?.[1];
        const freshFailure = execution ? await outboxTargetFailure(roots, scope, execution, bytes!) : 'outbox-invalid';
        if (freshFailure) {
          entry.status = 'failed';
          entry.reason = freshFailure;
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      }
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      try {
        if ((await fsp.lstat(target)).isSymbolicLink()) {
          entry.status = 'conflict';
          entry.reason = 'target-alias';
          entry.retryable = true;
          journal.updatedAt = nowOf();
          journal.phase = 'write';
          await writeJournalUnlocked(scope, roots, journal);
          continue;
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      if (isStreamed) {
        // Stream the exact source bytes into a temp sibling, then link it into
        // place without replacing an existing target.
        if (await publishStreamedFileExclusive(source, target, entry.sourceSha256) === 'written') {
          entry.status = 'written';
          entry.targetSha256 = entry.sourceSha256;
        } else if (!await safeRegularPath(roots.targetRoot, target)) {
          entry.status = 'failed';
          entry.reason = 'target-unreadable';
          entry.retryable = true;
        } else {
          const existing = await hashFileStream(target);
          if (existing === entry.sourceSha256) {
            entry.status = 'skipped';
            entry.targetSha256 = entry.sourceSha256;
          } else {
            entry.status = 'conflict';
            entry.reason = 'target-conflict';
            entry.retryable = true;
          }
        }
      } else {
        try {
          // Write the exact verified bytes, not a later re-read of the source path.
          if (entry.objectKind === 'pending_result_delivery' || entry.objectKind === 'kstar_observation_log') {
            await publishExclusiveBytes(target, bytes!);
          } else await fsp.writeFile(target, bytes!, { flag: 'wx' });
          entry.status = 'written';
          entry.targetSha256 = digest;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          const existingBytes = observation
            ? await readVerifiedMigrationBytes(targetRoot, entry.targetRelPath) : await fsp.readFile(target);
          const existing = hash(existingBytes);
          if (existing === digest || (observation && matchesObservationStream(entry.sourceIdHint, observation, existingBytes))) {
            entry.status = 'skipped'; entry.targetSha256 = existing;
          } else {
            entry.status = 'conflict'; entry.reason = 'target-conflict'; entry.retryable = true;
          }
        }
      }
      journal.updatedAt = nowOf();
      journal.phase = 'write';
      await writeJournalUnlocked(scope, roots, journal);
      if (entry.status === 'written') written += 1;
      if (options.stopAfter !== undefined && written >= options.stopAfter) return journal;
    }
    journal.phase = 'verify';
    // Verification MUST finish before the index is published. A target file
    // rewritten after the copy but before this pass becomes failed, and its
    // conversation row can never enter the published index.
    for (const entry of journal.entries) {
      if (entry.status === 'written' || entry.status === 'skipped') await verifyEntry(scope, sourceRoot, targetRoot, entry, journal.entries);
    }
    const verifiedCids = new Set(journal.entries
      .filter(entry => entry.objectKind === 'conversation_file' && (entry.status === 'written' || entry.status === 'skipped'))
      .map(entry => entry.sourceIdHint));
    const verifiedSpaceCids = new Set(journal.entries
      .filter(entry => entry.objectKind === 'space_conversation_file'
        && (entry.status === 'written' || entry.status === 'skipped'))
      .map(entry => `${entry.scopeKey}\u0000${entry.sourceIdHint}`));
    const verifiedProjectCids = new Set(journal.entries
      .filter(entry => entry.objectKind === 'project_conversation_file'
        && (entry.status === 'written' || entry.status === 'skipped'))
      .map(entry => `${entry.scopeKey}\u0000${entry.sourceIdHint}`));
    for (const si of journal.spaceIndexes ?? []) {
      if (si.status === 'failed') continue;
      const rows = si.rows.filter(row => verifiedSpaceCids.has(`${si.spaceId}\u0000${String(row.conversation_id ?? '')}`));
      if (!rows.length) {
        si.status = 'failed';
        si.reason = 'no-verified-targets';
        continue;
      }
      const target = path.join(targetRoot, si.relPath);
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      await assertNoSymlinkComponents(roots.targetRoot, target);
      const bytes = Buffer.from(`${JSON.stringify(si.shape === 'array' ? rows : { items: rows })}\n`);
      await fsp.writeFile(target, bytes);
      si.status = 'written';
      si.targetSha256 = hash(bytes);
    }
    for (const pi of journal.projectIndexes ?? []) {
      if (pi.status === 'failed') continue;
      const rows = pi.rows.filter(row => verifiedProjectCids.has(`${pi.projectId}\u0000${String(row.conversation_id ?? '')}`));
      if (!rows.length) {
        pi.status = 'failed';
        pi.reason = 'no-verified-targets';
        continue;
      }
      const target = path.join(targetRoot, pi.relPath);
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      await fsp.mkdir(path.dirname(target), { recursive: true });
      await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
      await assertNoSymlinkComponents(roots.targetRoot, target);
      const bytes = Buffer.from(`${JSON.stringify(pi.shape === 'array' ? rows : { items: rows })}\n`);
      await fsp.writeFile(target, bytes);
      pi.status = 'written';
      pi.targetSha256 = hash(bytes);
    }
    if (journal.index) {
      const index = journal.index;
      const verifiedRows = index.rows.filter(row => verifiedCids.has(String(row.conversation_id ?? '')));
      const target = path.join(targetRoot, index.relPath);
      const bytes = Buffer.from(`${JSON.stringify(verifiedRows)}\n`);
      const expectedDigest = hash(bytes);
      if (index.status === 'pending' && !verifiedRows.length) {
        index.status = 'failed';
        index.reason = 'no-verified-targets';
      } else if (index.status === 'pending') {
        await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await assertNoSymlinkComponents(roots.targetRoot, path.dirname(target));
        await assertNoSymlinkComponents(roots.targetRoot, target);
        // The index is derived migration metadata. On an explicit retry it may
        // be rebuilt from the verified rows; conversation JSONL stays exclusive.
        await fsp.writeFile(target, bytes);
        index.status = 'written';
      }
      if (index.status === 'written') {
        try {
          await assertNoSymlinkComponents(roots.targetRoot, target);
          const digest = hash(await fsp.readFile(target));
          if (digest !== expectedDigest) {
            index.status = 'failed'; index.reason = 'target-hash-mismatch';
          } else index.targetSha256 = digest;
        } catch { index.status = 'failed'; index.reason = 'target-unreadable'; }
      }
    }
    journal.complete = journal.entries.every(entry => entry.status === 'written' || entry.status === 'skipped')
      && !journal.warnings.some(w => w.code === 'damaged-jsonl' && KSTAR_OBSERVATION_REL.test(w.sourceRelPath ?? ''))
      && (journal.spaceIndexes ?? []).every(si => si.status === 'written')
      && (journal.projectIndexes ?? []).every(pi => pi.status === 'written')
      && (journal.index === null ? journal.entries.length > 0 : journal.index.status === 'written');
    if (!journal.complete && journal.entries.some(entry =>
      (entry.status === 'failed' || entry.status === 'conflict') && entry.retryable)) {
      journal.phase = 'write';
    }
    journal.updatedAt = nowOf();
    await writeJournalUnlocked(scope, roots, journal);
    return journal;
  });
}

/** Rebuild an isolated copy of the retained legacy account. The newer
 * target stays available so writes made since cutover can be reconciled. */
export async function rollbackAccountMigrationFiles(options: ImportAccountMigrationFilesOptions & { rollbackRoot: string }) {
  const roots = await prepareRoots(options.scope, options.authorizedSourceRoot, options.authorizedTargetRoot);
  return withMigrationLock(roots, async () => {
    const journal = await readJournalUnlocked(options.scope, roots);
    if (!journal) throw new AccountMigrationError('E_MIGRATION_JOURNAL_MISSING');
    const requested = path.resolve(options.rollbackRoot);
    if (!(await fsp.lstat(requested)).isDirectory()) throw new AccountMigrationError('E_MIGRATION_ROLLBACK_NOT_ISOLATED');
    const rollbackRoot = await fsp.realpath(requested);
    if ([roots.sourceRoot, roots.targetRoot].some(root => within(root, rollbackRoot) || within(rollbackRoot, root))) {
      throw new AccountMigrationError('E_MIGRATION_ROLLBACK_NOT_ISOLATED');
    }
    return fileEditLock(`account-migration-rollback:${rollbackRoot}`).runExclusive(async () => {
      if ((await fsp.readdir(rollbackRoot)).length) throw new AccountMigrationError('E_MIGRATION_ROLLBACK_NOT_EMPTY');
      const source = path.join(roots.sourceRoot, roots.userId);
      const destination = path.join(rollbackRoot, roots.userId);
      const staged = await fsp.mkdtemp(path.join(rollbackRoot, '.restore-'));
      const changedTargetEntries: Array<{ path: string; change: 'missing' | 'changed' }> = [];
      let restoredFiles = 0;
      async function copyDirectory(from: string, to: string): Promise<void> {
        for (const item of await fsp.readdir(from, { withFileTypes: true })) {
          const original = path.join(from, item.name);
          const copy = path.join(to, item.name);
          await assertNoSymlinkComponents(source, original);
          if (item.isDirectory()) {
            await fsp.mkdir(copy, { mode: 0o700 });
            await copyDirectory(original, copy);
          } else if (item.isFile()) {
            const digest = await hashFileStream(original);
            await fsp.copyFile(original, copy, constants.COPYFILE_EXCL);
            if (await hashFileStream(copy) !== digest || await hashFileStream(original) !== digest) {
              throw new AccountMigrationError('E_MIGRATION_SOURCE_CHANGED');
            }
            restoredFiles += 1;
          } else {
            throw new AccountMigrationError('E_MIGRATION_ROLLBACK_UNSUPPORTED_ENTRY');
          }
        }
      }
      try {
        for (const entry of journal.entries) {
          if (!entry.targetSha256) continue;
          const target = path.join(roots.targetRoot, roots.userId, entry.targetRelPath);
          if (!await safeRegularPath(roots.targetRoot, target)) {
            changedTargetEntries.push({ path: entry.targetRelPath, change: 'missing' });
          } else if (await hashFileStream(target) !== entry.targetSha256) {
            changedTargetEntries.push({ path: entry.targetRelPath, change: 'changed' });
          }
        }
        await assertNoSymlinkComponents(roots.sourceRoot, source);
        await copyDirectory(source, staged);
        await fsp.rename(staged, destination);
      } finally {
        await fsp.rm(staged, { recursive: true, force: true });
      }
      return { restoredAccountRoot: destination, restoredFiles, changedTargetEntries, pendingDomains: journal.pendingDomains };
    });
  });
}

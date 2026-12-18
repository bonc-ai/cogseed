import { requireContentCategory } from '../features/recall/content-category';
import { createHash } from 'node:crypto';
/**
 * IPC wiring — replaces `bridge/routes.py` for the Electron era.
 *
 * Two channel families:
 *   - `cogseed.invoke` (request/response): renderer → main with a logical
 *     channel name + payload; main returns `{ ok, ...result }` or
 *     `{ ok: false, error }`.
 *   - `cogseed.streamStart` (server-push events): renderer registers a
 *     unique `requestId`, main pushes each event via `webContents.send`
 *     on channel `stream:<requestId>`, terminated by `{ type: 'done' }`.
 *     `cogseed.streamCancel` aborts an in-flight stream.
 *
 * Handler tables below are the full router — add a new logical channel by
 * dropping it into `invokeHandlers` or `streamHandlers`.
 */
import { outboxRequeueIsolated } from '../features/p3394_bridge/outbound-outbox';


import { app, ipcMain, dialog, BrowserWindow, screen, type WebContents } from 'electron';
import { broadcastToRenderer } from './broadcast';
export { broadcastToRenderer } from './broadcast';

import * as users from '../features/users';
import { captureSessionAccountGuard } from '../model/core-agent/session-store';
import * as chats from '../features/chats';
import { captureConversationHistoryAccess, listAuthorizedConversationHistoryTitles } from '../features/personal_bot_collaboration';
import { capturePersonalBotFileScope, type ConversationFileScope } from '../features/personal_bot_file_scope';
import * as conversationAside from '../features/conversation_aside';
import * as kbQa from '../features/kb_qa';
import * as kbQaAgent from '../features/kb_qa_agent';
import * as kbSummary from '../features/kb_summary';
import * as kbMindmap from '../features/kb_mindmap';
import * as kbQuiz from '../features/kb_quiz';
import * as kbQuizFeedback from '../features/kb_quiz_feedback';
import * as kbDiscovery from '../features/kb_discovery';
import * as shareFeishu from '../features/share/feishu-share';
import * as shareCogseed from '../features/share/cogseed-publish';
import * as personalContextManager from '../features/personal_context/manager';
import * as modelClient from '../model/client';
import * as spaces from '../features/spaces';
import * as spacesArtifacts from '../features/spaces_artifacts';
import * as anchorFeature from '../features/anchor';
import * as spaceImport from '../features/space_import';
import * as spaceFiles from '../features/project_files';
import * as spaceLibraryIndexer from '../features/project_library_indexer';
import * as groupChat from '../features/group_chat';
import * as contacts from '../features/contacts/store';
import * as a2aConsultations from '../features/a2a/consultations';
import { answerAndDeliverConsultation, onConsultationChanged, recoverConsultations, requestConsultationForConversation } from '../features/a2a/consultation-service';
import { confirmReception, declineReception, expireStaleReceptions, listPendingReceptions, previewReceptionWorkspace } from '../features/a2a/reception-service';
import { runReception, type ReceptionQuestion } from '../features/a2a/reception-run';
import { cancelReceptionNudge } from '../features/a2a/reception-nudge';
import { startRelayPump } from '../features/a2a/relay-pump';
import * as outbound from '../features/a2a/outbound';
import { listA2AConversationsForContact } from '../features/a2a/conversation-list';
import { startPresenceHeartbeat } from '../features/contacts/presence';
import * as contactsHub from '../features/contacts/hub-client';
import * as confirmCards from '../features/group_chat/confirm-cards';
import { GroupEventChatProjector } from '../features/chat_events/project-group-event';
import {
  createChatEventProjectorState,
  projectUpstreamEvent,
} from '../features/chat_events/project-upstream';
import {
  respondInteraction,
  setInteractionBroadcast,
} from '../features/chat_events/interaction-hub';
import * as companionRepro from '../features/companion_repro';
import * as p3394 from '../features/p3394';
import { P3394IpcChannel } from '../features/p3394_bridge/ipc-channel';
import * as executionRecords from '../features/execution-records';
import * as executionLog from '../features/execution_log';
import * as workbench from '../features/workbench';
import * as cognition from '../features/cognition';
import * as recallCandidates from '../features/recall/candidate-service';
import { deferRecallCandidate } from '../features/recall/candidate-defer';
import { projectActivityCandidates, projectLegacyActivityCandidates } from '../features/recall/activity-projection';
import { withRecallCandidateCapabilities, projectReviewQueueCandidates } from '../features/recall/candidate-capabilities';
import { assertProductionCandidateTarget } from '../features/recall/production-target';
import * as recallSkillDrafts from '../features/recall/skill-draft-service';
import * as recallWorkspaceRefs from '../features/recall/workspace-refs';
import * as recallProjection from '../features/recall/context-projection';
import * as recallProjectionCard from '../features/recall/projection-card';
import * as recallProjectionMessage from '../features/recall/projection-message';
import * as kstarProjectionDecision from '../features/kstar/projection-decision-service';
import { readKstarTaskLifecycle } from '../features/kstar/lifecycle-adapter';
import { listKstarEpisodes } from '../features/kstar/episode-store';
import * as kstarFailures from '../features/kstar/failure-service';
import { listKstarImprovementOutcomes, KSTAR_IMPROVEMENT_CONCLUSIONS, type KstarImprovementConclusion } from '../features/kstar/improvement-outcome';
import * as recallProofs from '../features/recall/proof-service';
import * as rankingWeights from '../features/recall/catalog-ranking-weights';
import { listInjectionReceipts } from '../features/recall/injection-receipt';
import { listAssetUsageReceiptViews } from '../features/recall/asset-usage-receipt';
import * as recallUsage from '../features/recall/usage-service';
import * as recallUsageFeedback from '../features/recall/usage-feedback-service';
import * as recallSources from '../features/recall/source-catalog';
import * as recallCaptures from '../features/recall/capture-service';
import * as recallCaptureSettings from '../features/recall/capture-settings';
import * as recallViews from '../features/recall/recall-view-service';
import * as recallTeaching from '../features/recall/teaching-service';
import * as personalOntologyGroups from '../features/personal_ontology_groups';
import * as personalOntologyTemplateFiles from '../features/personal_ontology_template_files';
import * as personalOntologyCandidates from '../features/personal_ontology_candidates';
import * as poApi from '../features/po/api';
import type { GroupEvent } from '../features/group_chat/bus';
import { setGroupChatMessageBroadcaster } from '../features/group_chat/bus';
import { setCognitionChangeBroadcaster } from '../features/recall/store-events';
import * as agents from '../features/agents';
import { assertAssistantLifecycleAvailable } from '../features/assistant_lifecycle/admission';
import { setAutoTaskEnabled } from './auto-task-toggle';
import * as autoTasks from '../features/auto_tasks';
import { isAgentEnabled } from '../features/component_enabled';
import * as skills from '../features/skills';
import * as skillReverify from '../features/skill_reverify';
import * as skillTrust from '../features/skill_trust';
import * as marketplace from '../features/marketplace';
import * as templateCatalog from '../features/marketplace/template-catalog';
import * as templateRefs from '../features/template_refs';
import { recordAgentSessionStarts } from '../features/marketplace/engagement-event';
import * as notificationPermissions from '../features/notification_permissions';
import * as marketplaceBiz from '../features/marketplace_biz';
import * as marketplaceCache from '../features/marketplace_cache';
import * as marketplaceReconcile from '../features/marketplace_reconcile';
import * as cacheClearable from '../features/cache_clearable';
import * as contexts from '../features/contexts';
import * as localFileLinks from '../features/local_file_links';
import * as localTextExport from '../features/local_text_export';
import * as libraryTransfer from '../features/library_transfer';
import * as kbVector from '../features/kb_vector';
import * as kbIndexer from '../features/kb_indexer';
import { terminalEvents } from '../features/terminal/pty-sessions';
import * as chatAttachments from '../features/chat_attachments';
import * as conversationCopyMerge from '../features/conversation_copy_merge';
import * as chatArtifacts from '../features/chat_artifacts';
import * as conversationFiles from '../features/conversation_files';
import * as recycleBin from '../features/recycle_bin';
import * as search from '../features/search';
import * as auth from '../features/auth';
import * as customProviders from '../features/custom_providers';
import * as modelOverrides from '../features/model_overrides';
import { curatedModelsFor } from '../model/provider_catalog';
import * as modelAuthorizationDiscovery from '../features/model_authorization_discovery';
import { probeCcSwitch } from '../features/ccswitch_import';
import * as imageAuth from '../features/image_auth';
import * as searchAuth from '../features/search_auth';
import * as permissions from '../features/permissions';
import * as actionApproval from '../features/action_approval';
import * as appConfig from '../features/config';
import * as onboardingState from '../features/onboarding_state';
import * as cliFallback from '../features/cli_fallback';
import * as tourState from '../features/tour_state';
import * as cognitionExtraction from '../features/cognition_extraction';
import { detectAll, type LocalCliType } from '../features/local_agents/registry';
import * as avatars from '../features/avatars';
import * as commanderProfile from '../features/commander_profile';
import * as commanderRuntimeStats from '../features/commander_runtime_stats';
import * as commanderBackend from '../features/commander_backend';
import * as chatExecutionCapability from '../features/chat_execution_capability';
import * as cogseedBackend from '../features/cogseed_backend';
import * as stt from '../features/stt/stt-service';
import { getRendererTables, isLang, isUiLang, t } from '../i18n';
import { isPathAllowed } from '../util/path-sandbox';
import * as userWorkspace from '../features/user_workspace';
import { candidatePathsForHint } from '../features/workspace_path_hint';
import { invokeHandlers as localAgentsHandlers } from './local_agents';
import { p3394ExternalHandlers } from './p3394_external';
import { invokeHandlers as qualityHandlers } from './quality';
import { invokeHandlers as connectorsHandlers } from './connectors';
import { invokeHandlers as messagingHandlers } from './messaging';
import * as messagingBindings from '../features/messaging/bindings';
import * as messagingRegistry from '../features/messaging/registry';
import { annotateChannelConversations } from '../features/messaging/channel-annotation';
import { invokeHandlers as touchpointHandlers } from './touchpoints';
import { invokeHandlers as personalBotHandlers, readPersonalDraftHandle } from './personal-bot';
import { eduSeedBotHandlers } from './eduseed-bot';
import { personalBotDraftImportContract, personalBotDraftPickContract } from '../../shared/personal-bot-thread-contract';
import {
  actionApprovalRespondContract, conversationsSendStreamContract, groupChatAbortContract, groupChatSendContract,
} from '../../shared/personal-bot-actions-contract';
import { invokeHandlers as hubAccountHandlers } from './hub-account';
import { captureBotDesktopScope } from '../features/hub_account/bot-desktop-access';
import { fitThreadWindow } from '../features/window_state';
import { invokeHandlers as a2aReceptionHandlers } from './a2a-reception';
import { invokeHandlers as contributionHandlers } from './contribution';
import { invokeHandlers as memoryHandlers } from './memory';
import { invokeHandlers as ontologyGraphHandlers } from './ontology-graph';
import { invokeHandlers as semanticaSettingsHandlers } from './semantica-settings';
import { invokeHandlers as cognitionHandlers, ontologyErrorDetails } from './cognition';
import { invokeHandlers as transcriptHandlers } from './transcript';
import { invokeHandlers as meetingHandlers } from './meeting';
import { invokeHandlers as updatesHandlers } from './updates';
import { invokeHandlers as creatorHandlers } from './creator';
import { submitDeletion } from '../features/delete-confirmation';
import { genId12, readJsonl, safeId } from '../storage';
import { isMdEntityReadRefId, isOntologyMdRefId } from '../features/cognition/ontology-md/ref-id';
import { createLogger, logFromRenderer } from '../logger';
import {
  markConfirmationVisible as markDeleteConfirmationVisible,
  pendingDeletions,
} from '../model/core-agent/delete-file-confirm';
// 转写纠错的高危候选确认卡片。**必须静态导入**：动态 `await import()` 与别处的
// 静态 import 在 tsx/ESM 下会解析成两个模块实例，于是 IPC 翻的是 Map A、而工具
// 读的是 Map B，token 永远停在 pending（delete-file-confirm 明确记录过这个坑）。
import {
  markGlossaryConfirmationVisible,
  resolveGlossaryConfirmation,
} from '../model/core-agent/glossary-confirm';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fs from 'node:fs';
import { officeCliAvailable } from '../features/office/office_engine';
import { shell } from 'electron';
import { DEFAULT_USER_WORKSPACE, WS_ROOT, officeCliBinaryPath, projectFilesDir, userContextsDir, userLocalRoot, userMarketplaceSkillDir, userSkillsDir } from '../paths';
import {
  chatAttachmentDirForConversation,
  chatAttachmentRelPath,
  conversationMessageReadFile,
  findAutoTaskLocation,
  globalAutoTaskLocation,
} from '../util/project-layout';
import { readState as readGroupChatState } from '../features/group_chat/state';
import { logErrorRef } from '../util/log-redact';
import { chatMediaLocalPathFromUrl } from '../util/chat-media-url';
import { macosTccSensitivePath } from '../util/macos-tcc';
import { normalizeAppError } from '../util/app-error';
import { throttleLog } from '../util/log-throttle';
import { isTerminalHubAuthCode } from '../features/hub_account/auth-flow';
import {
  isTrustedIpcSender,
  parseInvokeEnvelope,
  parseStreamEnvelope,
  parseStreamRequestId,
} from './security';
import {
  officeEmptyBodyHtml,
  officeFragmentHasText,
  officePreviewKindForExt,
  wrapOfficePreviewHtml,
} from '../util/office-preview';
import { buildOfficePreview } from '../features/office/office_preview';
import { renderOfficeToPdf } from '../features/office/office_render';

const log = createLogger('ipc');

function markPreferencesDirty(): void {}

function conversationProjectHint(args: Record<string, any>): string | null | undefined {
  if (!Object.prototype.hasOwnProperty.call(args, 'project_id')) return undefined;
  const raw = args.project_id;
  if (raw === '' || raw === null) return null;
  if (typeof raw !== 'string' || !safeId(raw)) throw new Error('invalid project id');
  return raw;
}

async function recordDeletedConversationSource(
  userId: string,
  conversation: chats.Conversation,
): Promise<void> {
  await recallSources.removeCognitionSourceRef(userId, {
    kind: 'conversation',
    subtype: 'session',
    scope: 'conversation',
    id: conversation.conversation_id,
    title: conversation.title,
    sourceVersion: conversation.updated_at,
  }, false);
}

interface IpcContext {
  userId: string;
  user: { user_id: string; created_at: string };
  sender: WebContents;
}

type InvokeHandler = (payload: any, ctx: IpcContext) => Promise<any>;

function boundedText(value: unknown, field: string, max: number, required = true): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (required && !text) throw new Error(`${field} required`);
  if (text.length > max) throw new Error(`${field} too long`);
  return text;
}

function boundedModelIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new Error('selectedModels must be array');
  return value.slice(0, 100).map((model) => boundedText(model, 'model', 200)).filter(Boolean);
}

function boundedCustomProviderModel(value: unknown, field: string): {
  id: string;
  contextWindow: number;
  maxTokens: number;
  vision?: unknown;
  input?: unknown;
  capabilities?: unknown;
  reasoningLevels?: unknown;
  reasoningParamsMap?: unknown;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`${field} required`);
  const raw = value as {
    id?: unknown; contextWindow?: unknown; maxTokens?: unknown; vision?: unknown;
    input?: unknown; capabilities?: unknown; reasoningLevels?: unknown; reasoningParamsMap?: unknown;
  };
  const id = boundedText(raw.id, `${field}.id`, 200);
  const boundedInteger = (candidate: unknown, name: string, max: number): number => {
    if (!Number.isSafeInteger(candidate) || (candidate as number) <= 0 || (candidate as number) > max) {
      throw new Error(`${name} must be a positive safe integer at most ${max}`);
    }
    return candidate as number;
  };
  const contextWindow = boundedInteger(raw.contextWindow, `${field}.contextWindow`, 16_777_216);
  const maxTokens = boundedInteger(raw.maxTokens, `${field}.maxTokens`, 1_048_576);
  if (maxTokens > contextWindow) throw new Error(`${field}.maxTokens must not exceed contextWindow`);
  // 模型能力字段原样透传——严格校验在
  // custom_providers.normalizeModel（单一口径，避免两处规则漂移）。
  return {
    id,
    contextWindow,
    maxTokens,
    ...(raw.vision === undefined ? {} : { vision: raw.vision }),
    ...(raw.input === undefined ? {} : { input: raw.input }),
    ...(raw.capabilities === undefined ? {} : { capabilities: raw.capabilities }),
    ...(raw.reasoningLevels === undefined ? {} : { reasoningLevels: raw.reasoningLevels }),
    ...(raw.reasoningParamsMap === undefined ? {} : { reasoningParamsMap: raw.reasoningParamsMap }),
  };
}
type StreamHandler = (
  payload: any,
  ctx: IpcContext,
  signal: AbortSignal,
) => AsyncGenerator<any, void, unknown>;

function _activeUserIdForPicker(): string {
  try { return users.getActiveUserId(); } catch { return ''; }
}

function _usableDialogDefaultPath(candidate: string | undefined): string | undefined {
  if (!candidate || !path.isAbsolute(candidate)) return undefined;
  const abs = path.resolve(candidate);
  if (macosTccSensitivePath(abs, { recursive: true })) return undefined;
  try { return fs.statSync(abs).isDirectory() ? abs : undefined; }
  catch { return undefined; }
}

function _safeDialogDefaultPath(preferred?: string): string | undefined {
  const uid = _activeUserIdForPicker();
  const candidates: Array<string | undefined> = [preferred];
  if (uid) {
    try { candidates.push(userWorkspace.getWorkspacePath(uid)); } catch { /* ignore */ }
  }
  candidates.push(DEFAULT_USER_WORKSPACE, WS_ROOT);
  for (const candidate of candidates) {
    const usable = _usableDialogDefaultPath(candidate);
    if (usable) return usable;
  }
  return undefined;
}

const CHAT_PICK_EXTENSIONS = [...chatAttachments.ALLOWED_EXTENSIONS]
  .map((ext) => ext.replace(/^\./, ''))
  .sort();
const CONTEXT_PICK_EXTENSIONS = [
  'md', 'markdown', 'txt', 'csv', 'tsv', 'json', 'yaml', 'yml', 'log',
  'html', 'htm', 'xml', 'toml', 'ini', 'conf',
  'py', 'pyi', 'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'sh', 'bash', 'zsh', 'ps1', 'cmd', 'bat', 'rb', 'go', 'rs', 'java', 'kt',
  'c', 'cpp', 'cc', 'h', 'hpp', 'css', 'scss', 'less',
  'sql', 'graphql', 'gql',
  'pdf', 'docx', 'docm', 'xlsx', 'xlsm', 'pptx', 'pptm',
  'png', 'jpg', 'jpeg', 'webp', 'gif',
];
const PROJECT_PICK_EXTENSIONS = [
  ...CONTEXT_PICK_EXTENSIONS,
  'mp4', 'webm', 'mov', 'm4v', 'ogv',
];

async function _pickLocalFiles(
  title: string,
  extensions: string[],
  multiSelections = true,
  seedWorkspaceOnFirstOpen = false,
): Promise<string[]> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const ext = Array.from(new Set(extensions.map((x) => String(x || '').replace(/^\./, '').toLowerCase()).filter(Boolean)));
  const opts: Electron.OpenDialogOptions = {
    title,
    properties: multiSelections ? ['openFile', 'multiSelections'] : ['openFile'],
    filters: ext.length ? [{ name: 'Supported files', extensions: ext }] : undefined,
  };
  let preferred: string | undefined;
  if (seedWorkspaceOnFirstOpen) {
    const uid = _activeUserIdForPicker();
    preferred = uid ? userWorkspace.consumePickerFirstOpenDefault(uid) : undefined;
  }
  opts.defaultPath = _safeDialogDefaultPath(preferred);
  const res = parent
    ? await dialog.showOpenDialog(parent, opts)
    : await dialog.showOpenDialog(opts);
  if (res.canceled || !res.filePaths?.length) return [];
  return res.filePaths;
}

function _targetInDir(targetDir: unknown, baseName: string): string {
  const dir = typeof targetDir === 'string' ? targetDir.trim().replace(/^\/+|\/+$/g, '') : '';
  return dir ? `${dir}/${baseName}` : baseName;
}

interface LocalFileImportEntry {
  path: string;
  name: string;
  size?: number;
}

async function _importLocalFileEntries(payload: any, ctx: IpcContext): Promise<{ files: any[] }> {
  const scope = payload?.scope;
  const entries = Array.isArray(payload?.entries)
    ? payload.entries.slice(0, 200).filter((entry: unknown): entry is LocalFileImportEntry => {
      if (!entry || typeof entry !== 'object') return false;
      const item = entry as Partial<LocalFileImportEntry>;
      return typeof item.path === 'string'
        && path.isAbsolute(item.path)
        && typeof item.name === 'string'
        && !!item.name.trim();
    })
    : [];
  if (!entries.length) return { files: [] };

  const results = [];
  if (scope === 'contexts') {
    for (const entry of entries) {
      const name = path.basename(entry.name);
      const target = _targetInDir(payload?.targetDir, name);
      const ext = path.extname(name).toLowerCase();
      if (contexts.hasHiddenContextPathSegment(target)) {
        results.push({ ok: false, name, target, bytes: entry.size || 0, ext, reason: 'hidden' });
        continue;
      }
      if (!contexts.isSupportedContextFileName(target)) {
        results.push({ ok: false, name, target, bytes: entry.size || 0, ext, reason: 'ext' });
        continue;
      }
      const result = await contexts.importContextFileFromPath(target, entry.path);
      results.push({ name, target, bytes: entry.size || 0, ext, ...result });
    }
    return { files: results };
  }

  if (scope === 'space') {
    const spaceId = payload?.spaceId;
    if (!safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId)) {
      throw new Error('invalid spaceId');
    }
    for (const entry of entries) {
      const name = path.basename(entry.name);
      const targetName = _targetInDir(payload?.targetDir, name);
      const result = await spaceFiles.importSpaceFileFromPath(
        ctx.userId,
        spaceId,
        targetName,
        entry.path,
      );
      results.push({ name, targetName, ...result });
    }
    return { files: results };
  }
  throw new Error('invalid import scope');
}

// Resolve the workspace scope hint a renderer payload carries. cid is
// authoritative (conv.project_id is the truth, so a cid uniquely picks a
// project); projectId is the fallback for commander-tab clicks where no cid
// exists yet. Returns `undefined` for default scope.
async function _resolveWorkspaceScope(
  userId: string,
  payload: any,
): Promise<string | undefined> {
  if (payload && typeof payload.cid === 'string' && payload.cid && safeId(payload.cid)) {
    return await userWorkspace.resolveProjectIdForCid(userId, payload.cid);
  }
  if (payload && typeof payload.projectId === 'string' && payload.projectId && safeId(payload.projectId)) {
    return payload.projectId;
  }
  return undefined;
}

// Resolve the cid-scoped attachment dir from a renderer payload, when present.
// The file-tools' allowed-paths scope is "active workspace ∪ this cid's
// attachment dir"; reveal + preview must honour the same
// union so a user can preview an attachment they uploaded, not just files
// the LLM wrote into the workspace.
function _attachmentScopeForPayload(userId: string, payload: any): string | null {
  if (!payload || typeof payload.cid !== 'string' || !payload.cid) return null;
  if (!safeId(payload.cid)) return null;
  return path.resolve(chatAttachmentDirForConversation(userId, payload.cid));
}

// Project-file scope for sandbox checks. Takes the already-resolved projectId
// (computed by `_resolveWorkspaceScope`, which is cid-authoritative) rather
// than reading payload.projectId directly — this enforces that a caller
// passing `{cid, projectId}` where conv-cid.project_id !== projectId cannot
// reach a foreign project's files (the cid wins, the claimed projectId
// silently drops). When no cid is in payload, `_resolveWorkspaceScope`
// already falls back to payload.projectId, so the commander-tab path
// (project chip click before any conversation exists) continues to work.
function _projectFileScopeForUser(userId: string, projectId: string | undefined): string | null {
  if (!projectId || !safeId(projectId)) return null;
  return path.resolve(projectFilesDir(userId, projectId));
}

/**
 * 知识库文件 → 磁盘绝对路径，供 `kb.openFile`（预览）与 `kb.openExternal`
 * （用系统默认应用打开）共用。
 *
 * 两条路由：
 *   - 空间库（`spaceId` 存在）：路径相对该空间 contexts 目录，逐段校验不得逃逸；
 *   - 个人库：relPath 含库前缀，交给 `contexts.resolveContextFileAbsPath`
 *     （它自带越界/隐藏段/存在性校验）。
 * 失败抛错（'invalid spaceId' / 'invalid path' / 'not found: …'），调用方转成
 * `{ ok: false, error }` 回渲染层——与改动前 `kb.openFile` 的报错文案一致。
 */
async function resolveKbFileAbsPath(
  userId: string,
  spaceId: unknown,
  relPath: string,
): Promise<{ abs: string; spaceRoot: string | null }> {
  if (typeof spaceId === 'string' && spaceId) {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const { spaceContextsDir } = await import('../paths');
    const root = path.resolve(spaceContextsDir(userId, spaceId));
    const abs = path.resolve(root, relPath);
    if (abs !== root && !abs.startsWith(root + path.sep)) throw new Error('invalid path');
    return { abs, spaceRoot: root };
  }
  return { abs: contexts.resolveContextFileAbsPath(relPath), spaceRoot: null };
}

// 卡片视图会为可视卡片批量请求 Office 预览：按 path+size+mtime 做进程内
// LRU 缓存（上限 24 条），同一文件重复预览/卡片来回滚动不重复解析。
const _officePreviewCache = new Map<string, { at: number; html: string; kind: string; renderedBy?: string; fallbackReason?: string; slideCount?: number; renderedPages?: number }>();
const OFFICE_PREVIEW_CACHE_MAX = 24;

function _officePreviewCacheGet(key: string): { html: string; kind: string; renderedBy?: string; fallbackReason?: string; slideCount?: number; renderedPages?: number } | null {
  const hit = _officePreviewCache.get(key);
  if (!hit) return null;
  hit.at = Date.now();
  return { html: hit.html, kind: hit.kind, ...(hit.renderedBy ? { renderedBy: hit.renderedBy } : {}), ...(hit.fallbackReason ? { fallbackReason: hit.fallbackReason } : {}), ...(hit.slideCount !== undefined ? { slideCount: hit.slideCount } : {}), ...(hit.renderedPages !== undefined ? { renderedPages: hit.renderedPages } : {}) };
}

function _officePreviewCachePut(
  key: string,
  preview: { html: string; kind: string; renderedBy?: string; fallbackReason?: string; slideCount?: number; renderedPages?: number },
): void {
  _officePreviewCache.set(key, {
    at: Date.now(),
    html: preview.html,
    kind: preview.kind,
    ...(preview.renderedBy ? { renderedBy: preview.renderedBy } : {}),
    ...(preview.fallbackReason ? { fallbackReason: preview.fallbackReason } : {}),
    ...(preview.slideCount !== undefined ? { slideCount: preview.slideCount } : {}),
    ...(preview.renderedPages !== undefined ? { renderedPages: preview.renderedPages } : {}),
  });
  if (_officePreviewCache.size <= OFFICE_PREVIEW_CACHE_MAX) return;
  let oldestKey = '';
  let oldestAt = Infinity;
  for (const [k, v] of _officePreviewCache) {
    if (v.at < oldestAt) { oldestAt = v.at; oldestKey = k; }
  }
  if (oldestKey) _officePreviewCache.delete(oldestKey);
}

/** OfficeCLI availability/mtime participates in the preview cache key: a
 *  binary installed or updated after a text-only fallback must not keep
 *  serving the stale text preview. */
function _officePreviewEngineStamp(): string {
  try {
    if (!officeCliAvailable() || !officeCliBinaryPath()) return 'missing';
    return fs.statSync(officeCliBinaryPath()!).mtimeMs.toString();
  } catch {
    return 'missing';
  }
}

/** Disk cache for officePreviewPdf is bounded: keep the newest 16 PDFs. */
const OFFICE_PREVIEW_PDF_CACHE_MAX = 16;

function _pruneOfficePreviewPdfDir(dir: string): void {
  try {
    const entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith('.pdf'))
      .map((name) => {
        const full = path.join(dir, name);
        return { full, at: fs.statSync(full).mtimeMs };
      })
      .sort((a, b) => b.at - a.at);
    for (const stale of entries.slice(OFFICE_PREVIEW_PDF_CACHE_MAX)) {
      try { fs.rmSync(stale.full, { force: true }); } catch { /* best effort */ }
    }
  } catch { /* best effort */ }
}

/** Build the allowed-roots list for the file-class IPC sandbox. Personal
 *  sources use the feature-owned read ceiling; ordinary scopes retain workspace ∪
 *  current cid's attachment dir ∪ payload's project-file dir. The actual
 *  containment check happens via `util/path-sandbox.isPathAllowed`, which
 *  realpath-resolves both candidate and roots so a symlink planted inside
 *  any allowed root cannot exfiltrate to a path outside.
 *
 *  Centralised for `conversations.attachments.import` / `workspace.revealPath`
 *  / `produced.readText` / `produced.writeText` so the scope union stays in
 *  sync. Previously each handler did its own `path.resolve(target).startsWith(
 *  scope + path.sep)` triplet — lexical only, which let a symlink target
 *  outside the scope quietly slip through under a `<uid>` workspace path
 *  that itself contained one (the realistic attack: LLM-assisted skill
 *  drops a symlink into an attachment dir; user later writes to the
 *  apparent path through `produced.writeText` and the bytes land at
 *  attacker-chosen target). */
async function _ipcFileSandboxAllowedRoots(userId: string, payload: any): Promise<string[]> {
  try {
    const source = await capturePersonalBotFileScope(userId, payload?.cid);
    if (source.roots !== null) {
      source.assertCurrent();
      return [...source.roots];
    }
  } catch { return []; /* A broken source cannot borrow default/project roots. */ }
  const projectId = await _resolveWorkspaceScope(userId, payload);
  const roots: string[] = [userWorkspace.getWorkspacePath(userId, projectId)];
  const att = _attachmentScopeForPayload(userId, payload);
  if (att) roots.push(att);
  const pf = _projectFileScopeForUser(userId, projectId);
  if (pf) roots.push(pf);
  if (payload && typeof payload.cid === 'string' && safeId(payload.cid)) {
    try {
      const { getConversationWorkspacePath } = await import('../features/group_chat/conv_workspace');
      const conversationRoot = await getConversationWorkspacePath(userId, payload.cid);
      if (conversationRoot && path.isAbsolute(conversationRoot)) roots.push(conversationRoot);
    } catch {
      // Fail closed: an unresolvable conversation workspace must not broaden scope.
    }
  }
  return Array.from(new Set(roots));
}

/** Test-only export — see `test/main/ipc/{produced-readText,workspace-reveal}.test.ts`. */
export const _ipcFileSandboxAllowedRootsForTest = _ipcFileSandboxAllowedRoots;

async function _isConversationRecordedFile(userId: string, cid: string, absPath: string): Promise<boolean> {
  if (!safeId(cid)) return false;
  const target = path.resolve(absPath);
  const matches = (value: unknown): boolean =>
    typeof value === 'string' && !!value && path.resolve(value) === target;

  try {
    const messages = await chats.getMessages(userId, cid, 2000);
    for (const msg of messages as any[]) {
      const produced = Array.isArray(msg?.produced) ? msg.produced : [];
      if (produced.some(matches)) return true;
    }
  } catch { /* best-effort allow-list */ }

  return false;
}

const MAX_PATH_HINTS_PER_CALL = 50;

async function _isAllowedFileActionPath(userId: string, payload: any, absPath: string, access: 'read' | 'write' = 'write', captured?: ConversationFileScope): Promise<boolean> {
  let source: ConversationFileScope;
  let sourceAllowance: boolean | undefined;
  try {
    source = captured ?? await capturePersonalBotFileScope(userId, payload?.cid);
    sourceAllowance = source.allowsPath(absPath);
    if (sourceAllowance === false) return false;
  } catch { return false; }
  const { isPublishedOutputSnapshot, isPublishedOutputStoragePath } = await import('../features/cogseed_backend/published-output-snapshots');
  if (isPublishedOutputStoragePath(absPath)) {
    const cid = payload?.cid;
    return access === 'read' && typeof cid === 'string'
      && isPublishedOutputSnapshot(userId, cid, absPath) && !!await chats.getConversation(userId, cid);
  }
  if (sourceAllowance === true) return true;
  if (isPathAllowed(absPath, await _ipcFileSandboxAllowedRoots(userId, payload))) return true;
  // 本地文件夹导入：空间内容目录内的文件放行（文件夹导入产物在 `<空间>/imports/` 下，
  // 条目无 cid）。仅当调用方显式声明 spaceId 且该空间属于当前用户——防越权。
  const spaceId = payload?.spaceId;
  if (typeof spaceId === 'string' && safeId(spaceId) && await spaces.spaceExists(userId, spaceId)) {
    try {
      const { spaceContentDir } = await import('../paths');
      const contentDir = path.resolve(spaceContentDir(userId, spaceId));
      if (isPathAllowed(absPath, [contentDir])) return true;
    } catch { /* fall through */ }
  }
  const cid = payload?.cid;
  if (typeof cid !== 'string' || !cid) return false;
  try {
    const conv = await chats.getConversation(userId, cid);
    // Keep the legacy produced[] allow-list for live ordinary conversations only.
    // Personal assistant messages cannot grant file access with a path string;
    // they use authorized roots or the verified published-snapshot branch above.
    if (conv && !conv.deleted_at && !conv.personal_bot_agent_id && await _isConversationRecordedFile(userId, cid, absPath)) return true;
    // 空间会话工作区目录内的文件（部分工具直接写文件、未登记 produced）
    if (conv?.space_id) {
      const { getConversationWorkspacePath } = await import('../features/group_chat/conv_workspace');
      const wsDir = path.resolve(await getConversationWorkspacePath(userId, cid));
      if (isPathAllowed(absPath, [wsDir])) return true;
    }
  } catch { /* fall through to false */ }
  return false;
}

function _contextTreeHasPath(nodes: contexts.ContextNode[], relPath: string): boolean {
  for (const node of nodes || []) {
    if (node.path === relPath) return true;
    if (node.type === 'dir' && node.children?.length && _contextTreeHasPath(node.children, relPath)) return true;
  }
  return false;
}

async function _uniqueContextImportPath(rawName: string): Promise<string> {
  const name = path.basename(String(rawName || '').trim() || 'artifact');
  const ext = path.extname(name);
  const stem = ext ? name.slice(0, -ext.length) : name;
  const tree = await contexts.listContextsTree();
  if (!_contextTreeHasPath(tree, name)) return name;
  for (let i = 2; i < 1000; i += 1) {
    const candidate = `${stem}-${i}${ext}`;
    if (!_contextTreeHasPath(tree, candidate)) return candidate;
  }
  return `${stem}-${Date.now()}${ext}`;
}

function _libraryImportTargetName(payload: any, sourcePath: string): string {
  const raw = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : (typeof payload?.name === 'string' && payload.name.trim() ? payload.name.trim() : path.basename(sourcePath));
  return raw || path.basename(sourcePath) || 'artifact';
}

function _libraryTextTargetName(payload: any): string {
  const raw = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : (typeof payload?.path === 'string' && payload.path.trim() ? payload.path.trim() : '');
  return raw || 'archive.md';
}

async function _resolveLibraryTargetSpaceId(userId: string, payload: any): Promise<string | undefined> {
  const requestedScope = payload?.targetScope && typeof payload.targetScope === 'object'
    ? payload.targetScope
    : null;
  let spaceId: string | undefined;
  if (payload && typeof payload.cid === 'string' && payload.cid && safeId(payload.cid)) {
    const { getConversation } = await import('../features/chats');
    const conv = await getConversation(userId, payload.cid);
    const sid = (conv as any)?.space_id;
    spaceId = typeof sid === 'string' && sid ? sid : undefined;
  } else if (payload && typeof payload.spaceId === 'string' && payload.spaceId && safeId(payload.spaceId)) {
    spaceId = payload.spaceId;
  }
  if (requestedScope?.type === 'global') spaceId = undefined;
  if (requestedScope?.type === 'space' && typeof requestedScope.spaceId === 'string' && safeId(requestedScope.spaceId)) {
    spaceId = requestedScope.spaceId;
  }
  return spaceId;
}

async function _importProducedToLibrary(payload: any, ctx: IpcContext): Promise<any> {
  const target = payload?.path;
  if (typeof target !== 'string' || !target) throw new Error('missing path');
  const norm = path.resolve(target);
  if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
    throw new Error('path is outside the user workspace');
  }
  let st: fs.Stats;
  try { st = fs.statSync(norm); }
  catch { return { ok: false, error: 'not_found' }; }
  if (!st.isFile()) return { ok: false, error: 'not_supported' };

  const spaceId = await _resolveLibraryTargetSpaceId(ctx.userId, payload);
  const buf = fs.readFileSync(norm);
  const targetName = _libraryImportTargetName(payload, norm);
  if (spaceId) {
    const result = await spaceFiles.uploadSpaceFile(ctx.userId, spaceId, targetName, buf);
    if (!result.ok) return result;
    return { ok: true, scope: 'space', spaceId, info: result.info };
  }

  const relPath = typeof payload?.targetPath === 'string' && payload.targetPath.trim()
    ? payload.targetPath.trim()
    : await _uniqueContextImportPath(targetName);
  const result = contexts.uploadContextFile(relPath, buf);
  if (!result.ok) return result;
  return { ok: true, scope: 'global', path: result.path, bytes: result.bytes };
}

async function _writeTextToLibrary(payload: any, ctx: IpcContext): Promise<any> {
  const content = typeof payload?.content === 'string' ? payload.content : '';
  const targetName = _libraryTextTargetName(payload);
  const spaceId = await _resolveLibraryTargetSpaceId(ctx.userId, payload);
  if (spaceId) {
    const result = await spaceFiles.uploadSpaceFile(ctx.userId, spaceId, targetName, Buffer.from(content, 'utf8'));
    if (!result.ok) return result;
    return { ok: true, scope: 'space', spaceId, info: result.info };
  }

  const result = contexts.writeContextFile(targetName, content);
  if (!result.ok) return result;
  return { ok: true, scope: 'global', path: result.path };
}

export const _libraryWriteTextForTest = _writeTextToLibrary;
export const _libraryImportProducedForTest = _importProducedToLibrary;

/**
 * 把文本导出到用户本机文件夹；知识库副本由 `_writeTextToLibrary` 管理。
 * `features/local_file_links` 记录导入来源和用户选择过的本机落点：目录仍有效时
 * 直接导出；无映射或目录失效时打开系统保存框，默认下载目录，并记住成功的选择。
 * payload 的 `fileName` 是纯文件名，`sourcePath` 是用来反查本机落点的库内相对路径；
 * 不使用库内目标路径 `targetPath`。
 */
async function _writeTextToLocal(payload: any, ctx: IpcContext): Promise<any> {
  const content = typeof payload?.content === 'string' ? payload.content : '';
  if (!content) return { ok: false, error: 'empty content', code: 'E_EXPORT_EMPTY' };
  const fileName = localTextExport.sanitizeExportFileName(payload?.fileName || '');
  const sourceRel = typeof payload?.sourcePath === 'string' ? payload.sourcePath : '';
  const knownDir = sourceRel ? localFileLinks.localWriteDirForUser(ctx.userId, sourceRel) : null;
  if (knownDir) {
    const res = localTextExport.exportTextToDirectory(knownDir, fileName, content);
    return { ...res, scope: 'known_dir', dir: knownDir };
  }
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const options = {
    title: t('dialogs.export_text.title'),
    defaultPath: path.join(app.getPath('downloads'), fileName),
    filters: [{ name: t('dialogs.export_text.filter_text'), extensions: ['txt'] }],
  };
  const { canceled, filePath } = parent
    ? await dialog.showSaveDialog(parent, options)
    : await dialog.showSaveDialog(options);
  if (canceled || !filePath) return { ok: false, canceled: true, code: 'E_EXPORT_CANCELED' };
  const res = localTextExport.exportTextToPath(filePath, content);
  if (res.ok && sourceRel && res.path) localFileLinks.recordUserPickedTargetForUser(ctx.userId, sourceRel, res.path);
  return { ...res, scope: 'dialog' };
}

export const _libraryWriteTextToLocalForTest = _writeTextToLocal;

function _recycleDataChangeForPaths(paths: string[]): { domains: string[]; cids: string[]; recycle: true } {
  const domains = new Set<string>();
  const cids = new Set<string>();
  for (const raw of paths || []) {
    const rel = String(raw || '').replace(/\\/g, '/');
    if (!rel.startsWith('cloud/')) continue;
    const first = rel.slice('cloud/'.length).split('/', 1)[0];
    if (first === 'chats' || first === 'chat_attachments' || first === 'chat_artifacts' || first === 'sessions') {
      domains.add('chats');
    } else if (first === 'contexts') domains.add('contexts');
    else if (first === 'projects') {
      const parts = rel.split('/');
      const projectChild = parts[3] || '';
      if (projectChild === 'chats' || projectChild === 'chat_attachments' || projectChild === 'chat_artifacts' || projectChild === 'sessions') {
        domains.add('chats');
      } else if (projectChild === 'auto_tasks') {
        domains.add('auto_tasks');
      } else {
        domains.add('projects');
      }
    }
    else if (first === 'auto_tasks') domains.add('auto_tasks');
    else if (first === 'agents') domains.add('agents');
    else if (first === 'skills') domains.add('skills');
    else if (first === 'marketplace') domains.add('marketplace');
    else if (first === 'config') domains.add('component_enabled');

    const chatFile = /^cloud\/chats\/([^/]+)\.jsonl$/.exec(rel);
    const chatDir = /^cloud\/chats\/([^/]+)\//.exec(rel);
    const chatPool = /^cloud\/chat_(?:attachments|artifacts)\/([^/]+)\//.exec(rel);
    const projectChatFile = /^cloud\/projects\/[^/]+\/chats\/([^/]+)\.jsonl$/.exec(rel);
    const projectChatDir = /^cloud\/projects\/[^/]+\/chats\/([^/]+)\//.exec(rel);
    const projectChatPool = /^cloud\/projects\/[^/]+\/chat_(?:attachments|artifacts)\/([^/]+)\//.exec(rel);
    const cid = chatFile?.[1] || chatDir?.[1] || chatPool?.[1]
      || projectChatFile?.[1] || projectChatDir?.[1] || projectChatPool?.[1] || '';
    if (cid && safeId(cid) && cid !== 'agent' && cid !== 'skill') cids.add(cid);
  }
  return { domains: Array.from(domains), cids: Array.from(cids), recycle: true };
}

function _codedError(code: string): Error & { code: string } {
  const err = new Error(code) as Error & { code: string };
  err.code = code;
  return err;
}

async function _afterRecycleRestore(ctx: IpcContext, paths: string[]): Promise<void> {
  const change = _recycleDataChangeForPaths(paths);
  for (const raw of paths || []) {
    const rel = String(raw || '').replace(/\\/g, '/');
    if (rel.startsWith('cloud/contexts/')) {
      const ctxRel = rel.slice('cloud/contexts/'.length);
      if (ctxRel) {
        search.upsertContext(ctx.userId, ctxRel);
        kbIndexer.enqueue(ctx.userId, ctxRel, 'upsert');
      }
    }
    const projectFile = /^cloud\/projects\/([^/]+)\/(?:contexts|files)\/(.+)$/.exec(rel);
    if (projectFile && safeId(projectFile[1]) && projectFile[2]) {
      spaceLibraryIndexer.enqueue(ctx.userId, projectFile[1], projectFile[2], 'upsert');
    }
  }
  if (change.domains.includes('agents')) {
    try { agents.invalidateAgentListCache(); } catch { /* best-effort cache bust */ }
  }
  if (change.domains.includes('skills')) {
    try { skills.clearSkillListCache(); } catch { /* best-effort cache bust */ }
  }
  if (change.domains.includes('auto_tasks')) {
    autoTasks.rescheduleAllForActiveUser().catch((err) => {
      log.warn('auto task reschedule after recycle restore failed', { error: logErrorRef(err) });
    });
  }
  // 恢复直接把 `_index.json` 写回磁盘，绕过了 chats 的正常写入路径，内存里的
  // 会话索引/列表缓存（TTL 10s）不会自动失效——紧随其后的 getConversation 命中
  // 旧缓存就报 `conversation not found`，hydrate 失败、侧栏也就加不回会话。
  // 这与 sync 拉取是同一类“外部写盘”场景，复用同一个公共失效入口。必须在下面
  // 广播之前清掉，渲染层 hydrate 时才读得到刚恢复的行。
  if (change.domains.includes('chats')) {
    try { chats.invalidateConversationCaches(ctx.userId); } catch { /* best-effort cache bust */ }
  }
  // 复原是在设置页触发的，会话列表所在窗口不会自己重绘。复用删除/外部消息同款
  // 的 `conversations:updated` 推送，让侧栏按 cid 重新 hydrate 恢复出的会话，
  // 无需手动刷新。（之前这里把 change 丢弃，所以恢复后任务里看不到会话。）
  for (const cid of change.cids) {
    broadcastToRenderer('conversations:updated', { cid });
  }
}

// ── Invoke handlers ──────────────────────────────────────────────────────
// Contract: `(payload, { userId, sender }) => result` where result is
// merged into a `{ ok: true, ...result }` response. Throw to signal error.

/**
 * Resolve an installed skill's content directory for the workbench handlers.
 *
 * Checks the same roots in the same precedence order as
 * `skills.getSkillForEdit` (marketplace before custom) so a baseline pins the
 * tree the runtime would actually load. Returns null when the skill is absent,
 * letting callers report a readable refusal instead of hashing a missing path.
 */
function _resolveWorkbenchSkillDir(userId: string, skillId: string): string | null {
  const candidates = [
    userMarketplaceSkillDir(userId, skillId),
    path.join(userSkillsDir(userId), skillId),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'SKILL.md'))) return dir;
  }
  return null;
}

async function ensureKstarWakeProjectionConfirmed(
  userId: string,
  cid: string,
  requestId: string,
  decision: unknown,
  request: { kstar_decision?: { required?: unknown }; asset_confirmation_snapshot?: { projection_id?: unknown } },
): Promise<{ ok: false; error: string } | null> {
  if (decision !== 'approve') return null;
  if (request.kstar_decision?.required !== true) return null;
  if (typeof request.asset_confirmation_snapshot?.projection_id === 'string') return null;
  const lifecycle = await readKstarTaskLifecycle(userId, cid);
  const projectionId = lifecycle.requirement?.projectionId || lifecycle.projection?.id;
  if (!projectionId || !safeId(projectionId)) {
    return { ok: false, error: 'kstar wake request has no confirmed projection' };
  }
  const confirmed = await recallProjection.confirmAndApproveWake(userId, { cid, projectionId, wakeRequestId: requestId });
  if (confirmed.ok !== true) return { ok: false, error: confirmed.error || 'projection wake confirmation failed' };
  return null;
}

function _isRecipientOrigin(value: unknown): value is 'user_selection' | 'cli_fallback' | 'active_floor' {
  return value === 'user_selection' || value === 'cli_fallback' || value === 'active_floor';
}

// 旧个人本体直写通道已关闭：po.* 写通道曾留给兼容层，但唯一
// 渲染消费方（旧 personal-ontology 页）已退役（深链归一化到 recall），新本体工作台是唯一
// 入口且把旧记录当只读投影＋送审候选。为防止绕过共同本体命令服务直改旧文档，
// 与 po.candidates.confirm 同口径：结构化写通道一律拒绝并指向治理入口。
// features 层函数不动——主进程内部合法流程（候选管道、语义审查等）照常直调。
function legacyPoWriteClosed(): Promise<never> {
  return Promise.reject(new Error('legacy personal ontology writes are closed; edit through the governed ontology workbench commands instead'));
}

/** `expectedMessageId` 是用户看到的 pending 身份：缺省表示旧调用方不绑定；
 *  其它任何值都必须是可比较的非空字符串，类型不对就拒绝，而不是猜一个 id。 */
function _invalidExpectedMessageId(value: unknown): boolean {
  return value !== undefined && (typeof value !== 'string' || !value.trim());
}

const invokeHandlers: Record<string, InvokeHandler> = {
  ...creatorHandlers,
  // 双向交互（审批/提问）的渲染层回复入口。晚到/未知 id
  // 由 hub 幂等吞掉（返回 handled:false，不抛错）。
  'chat.interaction.reply': async (payload, ctx) => {
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    const interactionId = typeof raw.interaction_id === 'string' ? raw.interaction_id : '';
    if (!interactionId) return { ok: false, handled: false };
    const handled = respondInteraction(interactionId, {
      decision: raw.decision,
      answer: raw.answer,
    }, ctx.userId);
    return { ok: true, handled };
  },
  'stt.start': async (_payload, ctx) => stt.startSession(ctx.userId),
  'stt.pushAudio': async (payload, ctx) => {
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (typeof raw.sessionId !== 'string' || !safeId(raw.sessionId)) throw new Error('invalid session id');
    if (typeof raw.chunk !== 'string') throw new Error('invalid audio chunk');
    const bytes = Buffer.from(raw.chunk, 'base64');
    if (bytes.length % 2 !== 0) throw new Error('invalid pcm length');
    const samples = new Float32Array(bytes.length / 2);
    for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;
    stt.pushAudio(ctx.userId, raw.sessionId, samples);
    return { ok: true };
  },
  'stt.stop': async (payload, ctx) => {
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (typeof raw.sessionId !== 'string' || !safeId(raw.sessionId)) throw new Error('invalid session id');
    return stt.stopSession(ctx.userId, raw.sessionId);
  },
  'stt.cancel': async (payload, ctx) => {
    const raw = (payload && typeof payload === 'object' ? payload : {}) as Record<string, unknown>;
    if (typeof raw.sessionId !== 'string' || !safeId(raw.sessionId)) throw new Error('invalid session id');
    stt.cancelSession(ctx.userId, raw.sessionId);
  },
  'cogseed.task.start': async (payload, ctx) => cogseedBackend.cogseedIpcService.start(ctx.userId, payload),
  'cogseed.task.create': async (payload, ctx) => cogseedBackend.cogseedIpcService.create(ctx.userId, payload),
  'cogseed.task.reassign': async (payload, ctx) => cogseedBackend.cogseedIpcService.reassign(ctx.userId, payload),
  'cogseed.task.read': async (payload, ctx) => cogseedBackend.cogseedIpcService.read(ctx.userId, payload),
  'cogseed.task.cancel': async (payload, ctx) => cogseedBackend.cogseedIpcService.cancel(ctx.userId, payload),
  'cogseed.task.abort': async (payload, ctx) => cogseedBackend.cogseedIpcService.abort(ctx.userId, payload),
  'cogseed.task.retry': async (payload, ctx) => cogseedBackend.cogseedIpcService.retry(ctx.userId, payload),
  'cogseed.task.resume': async (payload, ctx) => cogseedBackend.cogseedIpcService.resume(ctx.userId, payload),
  'cogseed.task.action': async (payload, ctx) => cogseedBackend.cogseedIpcService.action(ctx.userId, payload),
  // Runtime steering: one host-validated instruction into the live run. No
  // second task/turn is enqueued; the controller keeps the original lease.
  'cogseed.task.steer': async (payload, ctx) => cogseedBackend.cogseedIpcService.steer(ctx.userId, payload),
  'cogseed.task.steer.status': async (payload, ctx) => cogseedBackend.cogseedIpcService.steerStatus(ctx.userId, payload),
  'cogseed.task.archived.purge': async (_payload, ctx) => cogseedBackend.cogseedIpcService.purgeArchived(ctx.userId),
  'cogseed.collaboration.action': async (payload, ctx) => cogseedBackend.cogseedIpcService.collaborationAction(ctx.userId, payload),
  'cogseed.task.events': async (payload, ctx) => cogseedBackend.cogseedIpcService.events(ctx.userId, payload),
  'cogseed.task.list': async (_payload, ctx) => cogseedBackend.cogseedIpcService.board(ctx.userId),
  // 个人 Bot 工作台：一条会话下的任务、执行设备与已交付产物（P0-A3）。
  'cogseed.task.conversation': async (payload, ctx) => cogseedBackend.cogseedIpcService.conversation(ctx.userId, payload),
  // 任务执行证据：公开页面、截图与逐文件发布回执（P0-A4）。按任务懒读。
  'cogseed.task.evidence': async (payload, ctx) => cogseedBackend.cogseedIpcService.evidence(ctx.userId, payload),
  'cogseed.agent.list': async (_payload, ctx) => cogseedBackend.cogseedIpcService.agents(ctx.userId),
  // 消费；dashboard/decideCognitionCandidate 的服务文件已随通道退役删除。
  'cogseed.dashboard.diagnostics': async (_payload, ctx) => cogseedBackend.cogseedIpcService.diagnostics(ctx.userId),
  'cogseed.worktree.list': async (_payload, ctx) => cogseedBackend.cogseedIpcService.worktrees(ctx.userId),
  'cogseed.worktree.create': async (payload, ctx) => cogseedBackend.cogseedIpcService.createWorktree(ctx.userId, payload),
  'cogseed.worktree.remove': async (payload, ctx) => cogseedBackend.cogseedIpcService.removeWorktree(ctx.userId, payload),
  'cogseed.connector.list': async (_payload, ctx) => cogseedBackend.cogseedIpcService.connectors(ctx.userId),
  'cogseed.kb.index': async (payload, ctx) => cogseedBackend.cogseedIpcService.kbIndex(ctx.userId, payload),
  'cogseed.kb.search': async (payload, ctx) => cogseedBackend.cogseedIpcService.kbSearch(ctx.userId, payload),
  'cogseed.kb.read': async (payload, ctx) => cogseedBackend.cogseedIpcService.kbRead(ctx.userId, payload),
  'cogseed.anchor.resolve': async (payload, ctx) => anchorFeature.anchorResolveIpc(ctx.userId, payload),
  'cogseed.kb.sources': async (_payload, ctx) => cogseedBackend.cogseedIpcService.kbSources(ctx.userId),
  'cogseed.connector.tools': async (payload, ctx) => cogseedBackend.cogseedIpcService.connectorTools(ctx.userId, payload),
  'cogseed.session.list': async (_payload, ctx) => ({ sessions: await cogseedBackend.cogseedIpcService.sessions(ctx.userId) }),
  'cogseed.session.read': async (payload, ctx) => cogseedBackend.cogseedIpcService.session(ctx.userId, payload),
  'cogseed.runtime.status': async (_payload, ctx) => cogseedBackend.cogseedIpcService.runtimeStatus(ctx.userId),
  'cogseed.runtime.restart': async (_payload, ctx) => cogseedBackend.cogseedIpcService.restartRuntime(ctx.userId),
  'cogseed.runtime.recover': async (_payload, ctx) => cogseedBackend.cogseedIpcService.recover(ctx.userId),

  // Execution log handlers
  'executionLog.readAll': async () => {
    return { records: executionLog.readAllRecords() };
  },
  'executionLog.readSince': async (payload) => {
    const sinceMs = typeof payload?.sinceMs === 'number' ? payload.sinceMs : Date.now();
    return { records: executionLog.readRecordsSince(sinceMs) };
  },
  'executionLog.cleanup': async () => {
    executionLog.cleanupOldRecords();
    return { ok: true };
  },

  'user.init': async () => {
    const user = await users.getOrCreateSelfUser();
    return user;
  },

  'conversations.list': async ({ mode, active_cid, expanded_projects, project_id, task_id, bucket, offset }, ctx) => {
    // Channel conversations get their sidebar grouping fields (platform
    // back-fill via bindings + live display name) on every list response;
    // persisted fields stay authoritative, the join is display-only.
    const annotate = async <T extends { conversation_id: string; channel_platform?: string }>(rows: readonly T[]): Promise<T[]> => {
      if (!rows.length) return [...rows];
      const [bindings, instances, waitingApproval] = await Promise.all([
        messagingBindings.listBindings(ctx.userId).catch(() => []),
        messagingRegistry.listInstances(ctx.userId).catch(() => []),
        // 唤醒状态只读索引（TTL 缓存）：侧栏据此给**每一行**打"等待你批准"标记。
        // 必须随列表下发——陈旧会话不会被轮询，光靠 /runtime 永远标不出来。
        import('../features/p3394/wake-store')
          .then((module) => module.pendingApprovalIndex(ctx.userId))
          .catch(() => ({ conversations: new Set<string>(), runs: new Set<string>() })),
      ]);
      return annotateChannelConversations(rows, bindings, instances).map((row) => ({
        ...row,
        waiting_approval: waitingApproval.conversations.has(row.conversation_id),
      }));
    };
    if (mode === 'startup') {
      const expandedProjectIds = String(expanded_projects || '')
        .split(',')
        .filter((id) => safeId(id));
      const result = await chats.listStartupConversations(ctx.userId, {
        activeConversationId: safeId(active_cid) ? active_cid : undefined,
        expandedProjectIds,
      });
      if (Array.isArray((result as { conversations?: unknown }).conversations)) {
        (result as { conversations: Awaited<ReturnType<typeof annotate>> }).conversations =
          await annotate((result as { conversations: Array<{ conversation_id: string; channel_platform?: string }> }).conversations);
      }
      return result;
    }
    if (mode === 'project') {
      if (!safeId(project_id)) throw new Error('invalid project id');
      const page = await chats.listProjectConversationPage(ctx.userId, project_id, offset);
      if (Array.isArray((page as { conversations?: unknown }).conversations)) {
        (page as { conversations: Awaited<ReturnType<typeof annotate>> }).conversations =
          await annotate((page as { conversations: Array<{ conversation_id: string; channel_platform?: string }> }).conversations);
      }
      return page;
    }
    if (mode === 'auto_task') {
      if (!safeId(task_id)) throw new Error('invalid auto task id');
      const page = await chats.listAutoTaskConversationPage(ctx.userId, task_id, offset);
      if (Array.isArray((page as { conversations?: unknown }).conversations)) {
        (page as { conversations: Awaited<ReturnType<typeof annotate>> }).conversations =
          await annotate((page as { conversations: Array<{ conversation_id: string; channel_platform?: string }> }).conversations);
      }
      return page;
    }
    if (mode === 'old_unprojected') {
      if (bucket !== 'last30' && bucket !== 'older') throw new Error('invalid conversation bucket');
      const page = await chats.listOldUnprojectedConversationPage(ctx.userId, bucket, offset);
      if (Array.isArray((page as { conversations?: unknown }).conversations)) {
        (page as { conversations: Awaited<ReturnType<typeof annotate>> }).conversations =
          await annotate((page as { conversations: Array<{ conversation_id: string; channel_platform?: string }> }).conversations);
      }
      return page;
    }
    return { conversations: await annotate(await chats.listConversations(ctx.userId)) };
  },

  'conversations.autoTaskCounts': async ({ task_ids } = {}, ctx) => {
    const ids = Array.isArray(task_ids) ? task_ids : [];
    return { counts: await chats.countAutoTaskConversations(ctx.userId, ids) };
  },

  // 批量取会话标题：证据来源解析要把 cid 翻成
  // 可读标题。只返回 title——不带正文、不带项目/成员信息；查无的 cid 不返回
  // 条目（渲染层据此显示「来源记录不可用」，而不是裸 id）。
  'conversations.titles': async ({ cids } = {}, ctx) => {
    if (!Array.isArray(cids) || cids.length > 50 || cids.some((cid) => typeof cid !== 'string' || !safeId(cid))) {
      throw new Error('invalid conversation title batch');
    }
    return { ok: true, titles: await listAuthorizedConversationHistoryTitles(ctx.userId, cids) };
  },
  'conversations.waitingApproval': async (_args, ctx) => {
    // 只回会话 id 列表（一次索引读，文件戳失效）：渲染层据此对**全部已知行**做
    // 绝对同步——只增不减的话，用户批准/中止之后标签会一直挂在那儿。
    const index = await import('../features/p3394/wake-store')
      .then((module) => module.pendingApprovalIndex(ctx.userId))
      .catch(() => ({ conversations: new Set<string>(), runs: new Set<string>() }));
    return { conversations: [...index.conversations].sort() };
  },

  'conversations.get': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const source = await captureConversationHistoryAccess(ctx.userId, cid, conversationProjectHint(args));
    const conv = await source.readDisplayConversation();
    // Same channel annotation as the list endpoints — a freshly hydrated
    // sidebar row (e.g. external inbound to a brand-new conversation) must
    // land in its channel group immediately. 单条也要带 waiting_approval：
    // 渲染层按行打标时若这里缺字段，刚 hydrate 的那行标记会被误清。
    const withApproval = async <T extends { conversation_id: string }>(row: T): Promise<T & { waiting_approval: boolean }> => {
      const index = await import('../features/p3394/wake-store')
        .then((module) => module.pendingApprovalIndex(ctx.userId))
        .catch(() => ({ conversations: new Set<string>(), runs: new Set<string>() }));
      return { ...row, waiting_approval: index.conversations.has(row.conversation_id) };
    };
    if (!conv.channel_platform) {
      const [bindings, instances] = await Promise.all([
        messagingBindings.listBindings(ctx.userId).catch(() => []),
        messagingRegistry.listInstances(ctx.userId).catch(() => []),
      ]);
      const [annotated] = annotateChannelConversations([conv], bindings, instances);
      const conversation = await withApproval(annotated || conv);
      source.assertCurrent();
      return { conversation };
    }
    const [instances] = await Promise.all([
      messagingRegistry.listInstances(ctx.userId).catch(() => []),
    ]);
    const [annotated] = annotateChannelConversations([conv], [], instances);
    const conversation = await withApproval(annotated || conv);
    source.assertCurrent();
    return { conversation };
  },

  'conversations.setPermissionMode': async (args, ctx) => {
    const { cid, permission_mode } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    if (permission_mode !== 'full' && permission_mode !== 'auto_approve' && permission_mode !== 'ask' && permission_mode !== 'danger_full_access') {
      throw new Error('invalid permission mode');
    }
    const conv = await chats.updateConversation(ctx.userId, cid, { permission_mode }, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: conv };
  },

  'conversations.history': async (args, ctx) => {
    const { cid, limit = 10, before, around_index } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const source = await captureConversationHistoryAccess(ctx.userId, cid, conversationProjectHint(args));
    const conv = await source.readDisplayConversation();
    const resolvedProjectId = conv.project_id ?? null;
    // Stamp the conv-bound agent's current enabled state so the renderer can
    // grey out the input + show a banner without making a second IPC round trip.
    // True for unbound (no agent_id) — input always allowed there.
    const agent_enabled = conv.agent_id ? isAgentEnabled(ctx.userId, conv.agent_id) : true;
    const runtime = await groupChat.runtimeStatus(ctx.userId, cid, resolvedProjectId);
    const requestedLimit = Math.max(1, Math.min(500, Math.floor(Number(limit) || 10)));
    const requestedBefore = Number(before);
    const requestedAroundIndex = Number(around_index);
    const hasAroundIndex = Number.isSafeInteger(requestedAroundIndex) && requestedAroundIndex >= 0;
    source.assertCurrent();
    const page = hasAroundIndex
      ? await chats.getMessagesPageAtIndex(
        ctx.userId, cid, requestedAroundIndex, requestedLimit, resolvedProjectId)
      : await chats.getMessagesPage(
        ctx.userId,
        cid,
        requestedLimit,
        Number.isSafeInteger(requestedBefore) && requestedBefore >= 0 ? requestedBefore : undefined,
        resolvedProjectId,
      );
    // 引用卡归属两家：历史引用行（aa-*）按本体对象/SKILL 指针对应到新家，
    // 旧消息同样生效；解析不到的保留原文案。
    const { enrichHistoryCitationHomes } = await import('../features/cognition/citation-homes');
    const { enrichProjectedHistory } = await import('../features/cogseed_backend/projected-history');
    const uiHistory = await enrichProjectedHistory(ctx.userId, cid, page.history);
    const history = enrichHistoryCitationHomes(ctx.userId, uiHistory as Array<{ recall_citations?: unknown }>);
    source.assertCurrent();
    return {
      conversation: { ...conv, ...runtime, agent_enabled },
      history,
      next_cursor: page.nextCursor,
      ...(hasAroundIndex && 'pageStart' in page && 'historyIndexes' in page ? {
        page_start: page.pageStart,
        history_indexes: page.historyIndexes,
      } : {}),
    };
  },

  // 确认卡片专用通道：幂等并直达总线，绕过渲染层发送队列；
  // action: 'confirm' | 'cancel'，取消也在本通道同步落盘 cancelled。
  'groupChat.sendConfirm': async ({ cid, artifactId, op, payload, action }, ctx) => {
    return confirmCards.sendConfirmAndMark({
      userId: ctx.userId,
      cid,
      artifactId,
      op: typeof op === 'string' ? op : String(op ?? ''),
      payload,
      action: action === 'cancel' ? 'cancel' : 'confirm',
    });
  },

  // ── Conversation aside: read-only side thread (see features/conversation_aside) ──
  // Never touches the main transcript or the group-chat bus. Business logic
  // stays in the feature; these handlers only validate and delegate.

  'aside.list': async ({ cid, project_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return {
      ok: true,
      turns: await conversationAside.listAsideTurns(ctx.userId, cid, project_id ?? null),
    };
  },

  'aside.clear': async ({ cid, project_id }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    await conversationAside.clearAsideTurns(ctx.userId, cid, project_id ?? null);
    return { ok: true };
  },

  'conversations.files.list': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectId = await userWorkspace.resolveProjectIdForCid(ctx.userId, cid);
    const workspaceRoot = userWorkspace.getWorkspacePath(ctx.userId, projectId);
    const state = await readGroupChatState(ctx.userId, cid);
    // 导入会话 / 详情页自定义：coding_project_dir（绝对路径，原始 Agent 项目
    // 目录）优先。即使目录已不存在也返回该路径——listWorkspaceFiles 报
    // rootExists:false，renderer 据此显示「已被移动或删除」并引导重新选择。
    // 系统/临时目录（旧版误绑定 $TMPDIR）不作为工作区根（会扫出一堆系统文件）。
    const codingDir = (state.coding_project_dir && path.isAbsolute(state.coding_project_dir))
      ? state.coding_project_dir
      : '';
    let root: string;
    if (codingDir) {
      const { isSystemTmpDir } = await import('../util/path-sandbox');
      root = isSystemTmpDir(codingDir)
        ? (state.workspace_dir ? path.join(workspaceRoot, state.workspace_dir) : workspaceRoot)
        : codingDir;
    } else {
      root = state.workspace_dir
        ? path.join(workspaceRoot, state.workspace_dir)
        : workspaceRoot;
    }
    return await conversationFiles.listWorkspaceFiles(root);
  },

  // 引导「工作区目录已被移动或删除」→ 用户重新选择目录后固化到本会话。
  // 安全边界：必须是本机真实存在的目录（绝对路径 + stat + realpath 规范化，
  // 防符号链接越权）；用户显式选择（explicit:true），之后不再被自动重指。
  'workspace.setCodingProjectDir': async ({ cid, dir }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof dir !== 'string' || !dir.trim()) throw new Error('dir required');
    const abs = path.isAbsolute(dir) ? dir : path.resolve(dir);
    let real = '';
    try {
      const st = await (await import('node:fs/promises')).stat(abs);
      if (!st.isDirectory()) throw new Error('not a directory');
      const { canonicalizePath, isSystemTmpDir } = await import('../util/path-sandbox');
      real = canonicalizePath(abs);
      // 拒绝系统/临时目录（选 /tmp 当工作区会扫出一堆系统文件）。
      if (isSystemTmpDir(real)) throw new Error('system/temp directory is not a valid workspace');
    } catch (err) {
      throw new Error(`workspace directory not found: ${(err as Error)?.message || String(err)}`);
    }
    const { setCodingProjectDir } = await import('../features/group_chat/state');
    await setCodingProjectDir(ctx.userId, cid, real, { explicit: true });
    return { ok: true, dir: real };
  },

  'conversations.clone': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const result = await conversationCopyMerge.cloneConversation(
      ctx.userId,
      cid,
      Object.prototype.hasOwnProperty.call(args, 'project_id') ? { projectIdHint } : {},
    );
    return { conversation: result.newConversation };
  },

  'conversations.merge': async (args, ctx) => {
    const { cids, title } = args;
    if (!Array.isArray(cids) || cids.some((cid) => !safeId(cid))) {
      throw new Error('invalid cids');
    }
    if (new Set(cids).size < 2) {
      throw new Error('at least two source conversations are required');
    }
    if (typeof title !== 'string') throw new Error('invalid title');
    const projectIdHint = conversationProjectHint(args);
    const result = await conversationCopyMerge.mergeConversations(
      ctx.userId,
      cids,
      {
        title,
        ...(Object.prototype.hasOwnProperty.call(args, 'project_id') ? { projectIdHint } : {}),
      },
    );
    return {
      conversation: result.newConversation,
      summary: result.summaryMessage,
      agent_summaries: result.agentSummaries,
    };
  },

  'conversations.create': async ({ title = '', spaceId = '', kind = '' } = {}, ctx) => {
    // Validate the spaceId belongs to this user before persisting it on
    // the conv record. Unknown / invalid spaceIds are dropped silently
    // (the conv lands without space membership) — the renderer should
    // not be able to put a conv into a space the backend doesn't know
    // about, but a stale / since-deleted sid coming from the commander chip
    // shouldn't fail the create either.
    let validSpaceId = '';
    if (spaceId && typeof spaceId === 'string' && safeId(spaceId)) {
      if (await spaces.spaceExists(ctx.userId, spaceId)) validSpaceId = spaceId;
    }
    // 会话 kind 白名单：目前只有 space_builder（空间模式）被允许透传；
    // 其余一律回落 normal，防止渲染层任意指定会话类型。
    const convKind = kind === 'space_builder' ? 'space_builder' : 'normal';
    const conv = await chats.createConversation(ctx.userId, {
      kind: convKind,
      title,
      ...(validSpaceId ? { spaceId: validSpaceId } : {}),
    });
    return { conversation: conv };
  },

  // ── 把已有会话移入或移出空间 ──
  // spaceId 合法且属于该用户 → 绑定；空/缺失 → 解绑（移出空间回到普通列表）。
  'conversations.setSpace': async (args, ctx) => {
    const { cid, spaceId } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    let validSpaceId: string | null = null;
    if (spaceId && typeof spaceId === 'string' && safeId(spaceId)) {
      if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('invalid spaceId');
      validSpaceId = spaceId;
    }
    const conv = await chats.setConversationSpace(
      ctx.userId, cid, validSpaceId, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: conv };
  },

  // ── 空间任务引用（任务级：产物 → references / 资产 → 上下文块）──────────
  'conversations.taskRefs.list': async ({ cid } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.getConversation(ctx.userId, cid);
    return { references: conv?.task_references || [] };
  },

  'conversations.taskRefs.add': async ({ cid, reference } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (!reference || typeof reference !== 'object') throw new Error('invalid reference');
    if (reference.kind !== 'artifact' && reference.kind !== 'asset') throw new Error('invalid reference kind');
    if (typeof reference.name !== 'string' || !reference.name) throw new Error('invalid reference name');
    const conv = await chats.getConversation(ctx.userId, cid);
    if (!conv) throw new Error('conversation not found');
    const refs = [...(conv.task_references || [])];
    if (refs.length >= 20) throw new Error('too many references');
    const item = {
      kind: reference.kind,
      name: String(reference.name).slice(0, 200),
      ...(typeof reference.source_cid === 'string' && reference.source_cid ? { source_cid: reference.source_cid } : {}),
      ...(typeof reference.source_title === 'string' && reference.source_title ? { source_title: String(reference.source_title).slice(0, 200) } : {}),
      ...(typeof reference.source_msg_id === 'string' && reference.source_msg_id ? { source_msg_id: reference.source_msg_id } : {}),
      ...(typeof reference.source_ts === 'string' && reference.source_ts ? { source_ts: reference.source_ts } : {}),
      ...(typeof reference.file_name === 'string' && reference.file_name ? { file_name: String(reference.file_name).slice(0, 200) } : {}),
      ...(typeof reference.asset_id === 'string' && reference.asset_id ? { asset_id: reference.asset_id } : {}),
      ...(typeof reference.asset_type === 'string' && reference.asset_type ? { asset_type: String(reference.asset_type).slice(0, 60) } : {}),
      ...(typeof reference.summary === 'string' && reference.summary ? { summary: String(reference.summary).slice(0, 400) } : {}),
    };
    const key = item.kind === 'asset'
      ? `asset:${item.asset_id || ''}`
      : `artifact:${item.source_cid || ''}:${item.file_name || ''}`;
    const dup = refs.some((r) => (r.kind === 'asset' ? `asset:${r.asset_id || ''}` : `artifact:${r.source_cid || ''}:${r.file_name || ''}`) === key);
    if (!dup) refs.push(item);
    await chats.updateConversation(ctx.userId, cid, { task_references: refs });
    return { references: refs };
  },

  'conversations.taskRefs.remove': async ({ cid, index } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.getConversation(ctx.userId, cid);
    if (!conv) throw new Error('conversation not found');
    const refs = [...(conv.task_references || [])];
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0 || i >= refs.length) throw new Error('invalid index');
    refs.splice(i, 1);
    await chats.updateConversation(ctx.userId, cid, { task_references: refs.length ? refs : undefined });
    return { references: refs };
  },

  'conversations.delete': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conversation = await chats.getConversation(ctx.userId, cid, conversationProjectHint(args));
    if (!conversation) return { deleted: false };
    await recycleBin.createAppRecycleBatchForConversation(ctx.userId, cid);
    const ok = await chats.deleteConversation(ctx.userId, cid, conversationProjectHint(args));
    if (ok) {
      // The conversation no longer exists by this point, so persist its
      // durable source reference directly. Do not revoke assets here: source
      // removal must remain an explicit user choice.
      await recordDeletedConversationSource(ctx.userId, conversation);
    }
    return { deleted: ok };
  },

  'conversations.pin': async (args, ctx) => {
    const { cid, pinned } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.setConversationPinned(
      ctx.userId, cid, !!pinned, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: conv };
  },

  'conversations.rename': async (args, ctx) => {
    const { cid, title } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const conv = await chats.renameConversation(
      ctx.userId, cid, title, conversationProjectHint(args));
    if (!conv) throw new Error('conversation not found');
    return { conversation: conv };
  },

  'conversations.completeSpaceBuilder': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    // 只允许标记 kind=space_builder 的会话；其余拒绝，防止任意会话被误标。
    const conv = await chats.getConversation(ctx.userId, cid, conversationProjectHint(args));
    if (!conv || conv.kind !== 'space_builder') throw new Error('not a space_builder conversation');
    const updated = await chats.updateConversation(
      ctx.userId, cid, { space_builder_completed: new Date().toISOString() }, conversationProjectHint(args));
    if (!updated) throw new Error('conversation not found');
    return { conversation: updated };
  },

  'conversations.deleteAll': async (_args, ctx) => {
    const convs = await chats.listConversations(ctx.userId);
    await recycleBin.createAppRecycleBatchForConversations(
      ctx.userId,
      convs.map((c) => c.conversation_id),
    );
    const deleted = await chats.deleteAllConversations(ctx.userId);
    // `deleteAllConversations` intentionally returns only a count. Re-check
    // each pre-delete row so a partial failure cannot create a tombstone for a
    // conversation that is still available.
    await Promise.all(convs.map(async (conversation) => {
      const remaining = await chats.getConversation(ctx.userId, conversation.conversation_id, conversation.project_id || null);
      if (!remaining) await recordDeletedConversationSource(ctx.userId, conversation);
    }));
    return { deleted };
  },

  'spaces.list': async (_payload, ctx) => {
    return { spaces: await spaces.listSpaces(ctx.userId) };
  },

  // Reference-only catalog for the workspace picker. Runtime skill loading has
  // its own trust gate; this route must not block first paint on deep rescans.
  'spaces.resources.catalog': async (_args, ctx) => {
    const [skillRows, agentRows] = await Promise.all([
      skills.listSkillCatalogForUser(ctx.userId),
      agents.listAgentsForUser(ctx.userId),
    ]);

    // 引导未完成时，过滤掉所有 CLI Agent
    let filteredAgents = agentRows;
    if (!onboardingState.getOnboardingCompleted()) {
      filteredAgents = agentRows.filter((agent) => {
        const runtime = agent && agent.runtime;
        if (runtime && (runtime.kind === 'cli' || runtime.kind === 'p3394-gateway')) {
          return false;
        }
        return true;
      });
    }

    return { skills: skillRows, agents: filteredAgents };
  },

  'spaces.create': async ({ name, system_name_key, template_id, primary_template_id, secondary_template_ids, icon, space_type, sustained_outcome, instructions, base_agent, base_agents, main_skill_ref, shared, join_mode, member_permission, description, cover, recommended_questions, projectDir } = {}, ctx) => {
    const result = await spaces.createSpace(ctx.userId, { name, system_name_key, template_id, primary_template_id, secondary_template_ids, icon, space_type, sustained_outcome, instructions, base_agent, base_agents, main_skill_ref, shared, join_mode, member_permission, description, cover, recommended_questions, projectDir });
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { space: result.space };
  },

  'spaces.createFromDraft': async ({ draft } = {}, ctx) => {
    if (!draft || typeof draft !== 'object') throw new Error('invalid draft');
    const result = await spaces.createSpaceFromDraft(ctx.userId, draft);
    if (!result.ok) {
      const err = result as { error: string; details?: string[] };
      throw new Error(err.details && err.details.length ? `invalid_draft: ${err.details.join('；')}` : err.error);
    }
    // corrections：资源引用（模板/技能/智能体）自动纠正/忽略说明（LLM 幻觉 id 的后端兜底）
    return { space: result.space, ...(result.corrections && result.corrections.length ? { corrections: result.corrections } : {}) };
  },

  'spaces.get': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const space = await spaces.getSpace(ctx.userId, spaceId);
    if (!space) throw new Error('not_found');
    const origin = await spaces.readSpaceOrigin(ctx.userId, spaceId);
    return { space, ...(origin ? { origin } : {}) };
  },

  // S5：Hub 空间模板一次建好空间（严格引用、按 request_id 去重）；结果码原样回给渲染层，不抛错。
  'spaces.createFromTemplate': async (args = {}, ctx) => {
    const { request_id, template, name, goal, instructions, project_dir, role_templates, extra_agents, extra_skills, base_agents, space_type, connector_types } = args;
    const refList = (v: unknown) => (Array.isArray(v) && v.length <= 50 ? v : null);
    if (!template || typeof template !== 'object' || typeof name !== 'string'
      || !refList(role_templates) || !refList(extra_agents) || !refList(extra_skills)
      || (goal !== undefined && typeof goal !== 'string') || (instructions !== undefined && typeof instructions !== 'string')
      || (project_dir !== undefined && typeof project_dir !== 'string')
      || (space_type !== undefined && !spaces.isSpaceType(space_type))
      || (connector_types !== undefined && (!Array.isArray(connector_types) || connector_types.length > 50
        || connector_types.some(type => typeof type !== 'string' || !type || type.length > 64)))
      || (base_agents !== undefined && (!Array.isArray(base_agents) || base_agents.length > 8))) {
      throw new Error('invalid template space request');
    }
    return spaces.createSpaceFromTemplate(ctx.userId, {
      request_id, template, name, goal, instructions, project_dir,
      role_templates, extra_agents, extra_skills, base_agents, space_type, connector_types, app_version: marketplace.currentAppVersion(),
    }, captureSessionAccountGuard(ctx.userId));
  },

  'spaces.update': async (args, ctx) => {
    // 全字段透传：后端 updateSpace 支持 name/icon/template_id/primary_template_id/
    // secondary_template_ids/space_type/sustained_outcome/instructions/base_agent/
    // base_agents/main_skill_ref/gate_status/pinned_at。除 name/icon/template_id
    // 外均按「调用方是否显式传入」转发（undefined 视为不改），避免静默丢字段——
    // 旧版只收 name/icon/template_id，导致空间目标（sustained_outcome）等更新被丢弃。
    const {
      spaceId, name, icon, template_id, primary_template_id, secondary_template_ids,
      space_type, sustained_outcome, instructions, base_agent, base_agents,
      main_skill_ref, gate_status, shared, join_mode, member_permission,
    } = args || {};
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const { workspaceResourceUpdateSchema } = await import('../../shared/workspace-creation-contract');
    const resourceUpdate = workspaceResourceUpdateSchema.parse(args ?? {});
    const { assertWorkspaceRoleResources, assertWorkspaceResourceChanges } = await import('../features/personal_bot_workspace');
    const account = captureSessionAccountGuard(ctx.userId);
    const roles = [primary_template_id, ...(Array.isArray(secondary_template_ids) ? secondary_template_ids.slice(0, 2) : [])]
      .filter((id): id is string => typeof id === 'string' && Boolean(id));
    await Promise.all([
      ...roles.map(id => assertWorkspaceRoleResources(ctx.userId, id)),
      assertWorkspaceResourceChanges(ctx.userId, resourceUpdate),
    ]);
    account();
    const result = await spaces.updateSpace(ctx.userId, spaceId, {
      ...resourceUpdate,
      name, icon, template_id,
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'primary_template_id') ? { primary_template_id } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'secondary_template_ids') ? { secondary_template_ids } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'space_type') ? { space_type } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'sustained_outcome') ? { sustained_outcome } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'instructions') ? { instructions } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'base_agent') ? { base_agent } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'base_agents') ? { base_agents } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'main_skill_ref') ? { main_skill_ref } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'gate_status') ? { gate_status } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'pinned_at') ? { pinned_at: args.pinned_at } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'shared') ? { shared: args.shared } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'join_mode') ? { join_mode: args.join_mode } : {}),
      ...(Object.prototype.hasOwnProperty.call(args || {}, 'member_permission') ? { member_permission: args.member_permission } : {}),
    }, account);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { space: result.space };
  },

  'spaces.delete': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const result = await spaces.deleteSpace(ctx.userId, spaceId);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { ok: true };
  },

  // 在系统文件管理器中打开空间文件夹（macOS 访达 / Windows 资源管理器）。
  // 路径由主进程从 spaceId 解析，渲染端不提供任意路径。
  //
  // 空间绑定了本地项目目录时打开**用户自己的项目目录**：那才是这个空间干活的
  // 地方，打开 CogSeed 家里的内部目录对用户毫无意义（历史空间未绑定 → 行为不变）。
  'spaces.openInFinder': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    try {
      const space = await spaces.getSpace(ctx.userId, spaceId);
      const bound = space?.project_dir;
      if (bound && fs.statSync(bound).isDirectory()) {
        const boundErr = await shell.openPath(bound);
        if (boundErr) throw new Error(boundErr);
        return { ok: true, path: bound };
      }
    } catch (err) {
      // 绑定目录已消失（外接盘未挂载等）→ 回落到空间内部目录，不要让按钮变成哑的
      if (err instanceof Error && !/ENOENT|ENOTDIR/.test(err.message)) {
        log.warn(`spaces.openInFinder project_dir failed sid=${spaceId}: ${err.message}`);
      }
    }
    const { spaceContentDir } = await import('../paths');
    const target = spaceContentDir(ctx.userId, spaceId);
    try {
      const st = fs.statSync(target);
      if (!st.isDirectory()) throw new Error('not_a_directory');
    } catch {
      // 空间目录未创建（无产物/附件）→ 打开其父级，仍能定位到空间文件夹
      const parent = path.dirname(target);
      const openErr = await shell.openPath(parent);
      if (openErr) throw new Error(openErr);
      return { ok: true, path: parent };
    }
    const openErr = await shell.openPath(target);
    if (openErr) throw new Error(openErr);
    return { ok: true, path: target };
  },

  'spaces.resources.add': async ({ spaceId, kind, id } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (kind !== 'skill' && kind !== 'agent') throw new Error('invalid kind');
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    const result = await spaces.addSpaceResource(ctx.userId, spaceId, kind, id);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return result.resources;
  },

  'spaces.resources.remove': async ({ spaceId, kind, id } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (kind !== 'skill' && kind !== 'agent') throw new Error('invalid kind');
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    const result = await spaces.removeSpaceResource(ctx.userId, spaceId, kind, id);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return result.resources;
  },

  'spaces.resources.pruneInvalid': async ({ spaceId } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const [sAgents, sSkills] = await Promise.all([
      agents.listAgentsForUser(ctx.userId).catch(() => []),
      skills.listSkillCatalogForUser(ctx.userId).catch(() => []),
    ]);

    // 引导未完成时，过滤掉所有 CLI Agent
    let filteredAgents = sAgents;
    if (!onboardingState.getOnboardingCompleted()) {
      filteredAgents = sAgents.filter((agent) => {
        const runtime = agent && agent.runtime;
        if (runtime && (runtime.kind === 'cli' || runtime.kind === 'p3394-gateway')) {
          return false;
        }
        return true;
      });
    }

    const result = await spaces.pruneInvalidSpaceResources(ctx.userId, spaceId, {
      skills: new Set(sSkills.map((s) => s.id)),
      agents: new Set(filteredAgents.map((a) => a.agent_id)),
    });
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { removed: result.removed };
  },

  // 模板目录：唯一正式出口在 Personal Ontology。返回 RoleTemplateSummary
  // （templateId/name/description/version/installed/bundle），**不含**
  // preset_groups / sections / 字段值 / group_id —— 见 personal_ontology_contract.ts。
  'personalOntology.templates.catalog': async (_payload, ctx) => {
    const contract = await import('../features/personal_ontology_contract');
    return { templates: await contract.listRoleTemplateSummaries(ctx.userId) };
  },

  // 情境入口场景列表（教育/写作/职场+自定义）。场景归属未裁决，先统一从 contract 出。
  'personalOntology.scenarios.list': async (_payload, _ctx) => {
    const contract = await import('../features/personal_ontology_contract');
    return { scenarios: contract.listRoleScenarios() };
  },

  // ── 空间三个页签的数据源 ───────────────────────────────────────────
  'spaces.conversations.list': async ({ spaceId } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    return { conversations: await chats.listSpaceConversations(ctx.userId, spaceId) };
  },

  'spaces.assistants.list': async ({ spaceId } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const { listWorkspaceAssistants } = await import('../features/personal_bot_workspace');
    return { assistants: await listWorkspaceAssistants(ctx.userId, spaceId) };
  },

  'spaces.artifacts.list': async ({ spaceId } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    return { artifacts: await spacesArtifacts.listSpaceArtifacts(ctx.userId, spaceId) };
  },

  'personal_bot.artifacts_list': async (payload, ctx) => {
    const { listPersonalBotArtifacts } = await import('../features/personal_bot_artifacts');
    return { artifacts: await listPersonalBotArtifacts(ctx.userId, payload) };
  },

  'personal_bot.artifact_action': async (payload, ctx) => {
    const action = payload?.action;
    if (action !== 'preview' && action !== 'open' && action !== 'download') throw new Error('invalid output action');
    const service = await import('../features/personal_bot_artifacts');
    const { output, assertCurrent } = await service.resolvePersonalBotArtifact(ctx.userId, payload);
    const file = { cid: output.cid, path: output.path };
    assertCurrent();
    if (action === 'open') {
      if (output.kind === 'web') await invokeHandlers['conversations.artifacts.openExternal']({ cid: output.cid, artifactId: output.artifactId }, ctx);
      else await invokeHandlers['workspace.openFile'](file, ctx);
      assertCurrent();
      return { opened: true };
    }
    if (action === 'preview') {
      if (output.previewKind === 'text' || output.previewKind === 'office') {
        const result = await invokeHandlers[output.previewKind === 'text' ? 'produced.readText' : 'produced.officePreviewHtml'](file, ctx);
        assertCurrent();
        if (!result.ok) return result;
        return { preview: output.previewKind === 'text' ? { kind: 'text', text: result.text } : { kind: 'html', html: result.html } };
      }
      if (output.previewKind === 'image' || output.previewKind === 'frame') {
        if (output.kind === 'file') {
          const available = output.previewKind === 'image' ? chatAttachments.resolveLocalMediaPath(output.path) : chatAttachments.resolveLocalPreviewPath(output.path);
          if (!available.ok) throw new Error('output preview is unavailable');
        }
        return { preview: { kind: output.previewKind, url: service.personalBotArtifactPreviewUrl(output) } };
      }
      throw new Error('output format has no preview');
    }
    const name = output.kind === 'web' ? `${path.basename(output.name.replace(/\\/g, '/')).replace(/[<>:"|?*]/g, '_') || 'artifact'}.zip` : output.name;
    const options = { defaultPath: path.join(app.getPath('downloads'), name) };
    const parent = BrowserWindow.getFocusedWindow();
    const result = parent ? await dialog.showSaveDialog(parent, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return { canceled: true };
    assertCurrent();
    await service.exportPersonalBotArtifact(ctx.userId, output, result.filePath);
    return { canceled: false };
  },

  // 删除空间产物（产物页「更多」→ 删除产物）。破坏性操作由渲染层二次确认；
  // 这里以空间产物列表为准重新解析目标（path 或 artifactId 精确命中），拒绝
  // 任意外部路径。web artifact 删除整个产物目录，文件产物删除文件本身
  // （macOS 走废纸篓，其余平台回退 rm）。删除后失效产物缓存与文件索引。
  'spaces.artifacts.delete': async ({ spaceId, path: targetPath, artifactId, cid } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof targetPath !== 'string' || !targetPath) throw new Error('missing path');
    const wanted = path.resolve(targetPath);
    const entries = await spacesArtifacts.listSpaceArtifacts(ctx.userId, spaceId);
    const target = entries.find((e) => (
      (e.path && path.resolve(e.path) === wanted)
      || (typeof artifactId === 'string' && artifactId && e.artifactId === artifactId)
    ));
    if (!target || !target.path) throw new Error('artifact not found in space');
    // web artifact → 删除整个产物目录；文件 → 删除文件本身
    let victim = path.resolve(target.path);
    if (target.type === 'artifact') victim = path.dirname(victim);
    let st: fs.Stats;
    try { st = fs.statSync(victim); }
    catch { return { ok: false, error: 'not_found' }; }
    try {
      if (typeof shell.trashItem === 'function') await shell.trashItem(victim);
      else if (st.isDirectory()) fs.rmSync(victim, { recursive: true, force: true });
      else fs.unlinkSync(victim);
    } catch (err) {
      try {
        if (st.isDirectory()) fs.rmSync(victim, { recursive: true, force: true });
        else fs.unlinkSync(victim);
      }
      catch {
        return { ok: false, error: String((err as Error).message || 'delete failed') };
      }
    }
    spacesArtifacts.invalidateSpaceArtifacts(spaceId);
    try {
      const fileIndexer = require('../features/file_indexer') as { invalidateFileCache?: (userId: string, absPath: string) => void };
      fileIndexer.invalidateFileCache?.(ctx.userId, victim);
    } catch { /* cache invalidation is best-effort */ }
    void cid;
    return { ok: true, path: victim };
  },

  // 本地文件夹导入（复制进空间内容目录 imports/，保留目录结构）。
  // 进度经 broadcastToRenderer 推送 'workspace-import:progress'（preload PUSH_EVENT_PREFIXES 白名单内）。
  //
  // ⚠️ 新建空间弹窗**不再调用**它：那里的"本地文件夹"现在表示"绑定项目目录、
  // 就地干活"（spaces.create 的 projectDir）。这里保留的是复制式导入能力本身
  // ——老空间 `imports/` 的数据仍要能扫、能打开（见 spaces_artifacts.scanImportedFiles
  // 与 _isAllowedFileActionPath 的空间内容目录放行），将来做显式的「导入资料」
  // 入口时也直接复用，不必重写一遍带限额/跳过清单/进度回调的实现。
  'workspace.importFolder': async ({ spaceId, sourceDir } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof sourceDir !== 'string' || !path.isAbsolute(sourceDir)) throw new Error('invalid sourceDir');
    return spaceImport.importFolderIntoSpace(ctx.userId, spaceId, sourceDir, (p) => {
      broadcastToRenderer('workspace-import:progress', p);
    });
  },

  // ── 空间作用域（@ 选择器按空间能力过滤：agents ∪ skills = 模板 bundle ∪ extra）──
  // 语义与 runner 一致：空间缺失/空配置/全失效 → scope=null（全局可见不过滤）。
  'spaces.scope.resolve': async ({ spaceId } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('invalid spaceId');
    const scope = await spaces.resolveSpaceScope(ctx.userId, spaceId);
    return { scope }; // null = 全局；否则 { skills: string[]; agents: string[] }
  },

  // ── 项目 ↔ 空间绑定 ───────────────────────────────────────────────────
  'spaces.instructions.get': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const result = await spaces.readSpaceInstructions(ctx.userId, spaceId);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { content: result.content, limit: result.limit };
  },

  'spaces.instructions.set': async ({ spaceId, content }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof content !== 'string') throw new Error('invalid content');
    const result = await spaces.writeSpaceInstructions(ctx.userId, spaceId, content);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { ok: true };
  },

  'spaces.files.list': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    return { files: await spaceFiles.listSpaceFiles(ctx.userId, spaceId) };
  },

  'spaces.files.tree': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    return { tree: await spaceFiles.listSpaceFileTree(ctx.userId, spaceId) };
  },

  'spaces.files.mkdir': async ({ spaceId, path: relPath }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof relPath !== 'string' || !relPath) throw new Error('invalid path');
    return spaceFiles.createSpaceDir(ctx.userId, spaceId, relPath);
  },

  'spaces.files.upload': async ({ spaceId, name, data }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof data !== 'string') throw new Error('missing data');
    if (data.length > 12 * 1024 * 1024) {
      return { ok: false, error: 'large uploads require path-based import', code: 'E_IMPORT_PATH_REQUIRED' };
    }
    const buf = Buffer.from(data, 'base64');
    return spaceFiles.uploadSpaceFile(ctx.userId, spaceId, name || '', buf);
  },

  'spaces.files.pickAndUpload': async ({ spaceId, targetDir } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    const picked = await _pickLocalFiles('Choose files', PROJECT_PICK_EXTENSIONS, true);
    assertCurrent();
    const results = [];
    for (const filePath of picked) {
      assertCurrent();
      const name = path.basename(filePath);
      try {
        const targetName = _targetInDir(targetDir, name);
        const res = await spaceFiles.importSpaceFileFromPath(ctx.userId, spaceId, targetName, filePath, { assertCurrent });
        results.push({ name, targetName, ...res });
      } catch (err) {
        results.push({ ok: false, name, error: (err as Error)?.message || String(err) });
      }
    }
    return { ok: true, files: results };
  },

  // 共享知识库（空间）文件夹导入：目录选择器 → 递归收集白名单文件 → 镜像目录结构导入。
  'spaces.files.pickAndUploadDir': async ({ spaceId, targetDir } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const res = parent
      ? await dialog.showOpenDialog(parent, { title: '导入文件夹', properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ title: '导入文件夹', properties: ['openDirectory'] });
    assertCurrent();
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const dirAbs = res.filePaths[0];
    const folderName = path.basename(dirAbs);
    const files = await contexts.collectImportableFilesFromDir(dirAbs);
    const results: Array<Record<string, unknown>> = [];
    for (const f of files) {
      assertCurrent();
      const targetName = _targetInDir(targetDir, `${folderName}/${f.rel}`);
      try {
        const r = await spaceFiles.importSpaceFileFromPath(ctx.userId, spaceId, targetName, f.abs, { assertCurrent });
        results.push({ name: f.rel, target: targetName, ...r });
      } catch (err) {
        results.push({ ok: false, name: f.rel, target: targetName, error: (err as Error)?.message || String(err) });
      }
    }
    return {
      ok: true,
      folder: folderName,
      scanned: files.length,
      imported: results.filter((r) => r.ok).length,
      files: results,
    };
  },

  // 共享知识库（空间）导入个人知识库：把个人库（contexts/）内容镜像导入到空间（spaces/），
  // 对齐 ima「从个人知识库导入」：源目录结构保留，走空间索引队列（upsert）统一入库。
  'spaces.files.importFromLib': async ({ spaceId, libName } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    const r = await spaceImport.importLibIntoSpace(ctx.userId, spaceId, String(libName || ''));
    if (r.ok === false) return { ok: false, error: r.error };
    return { ok: true, scanned: r.scanned, imported: r.imported, files: r.files };
  },

  // 共享知识库（空间）按选中的个人库文件导入：paths 为相对 contexts 根的文件路径数组
  // （如 ["班级建设资料/a.pdf", "挑战资料/b.docx"]），供「导入内容」弹窗勾选后调用。
  'spaces.files.importFromLibFiles': async ({ spaceId, paths } = {}, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    const list = Array.isArray(paths) ? paths.map((p) => String(p || '')).filter(Boolean) : [];
    if (!list.length) return { ok: false, error: 'no files selected' };
    const contextsRoot = userContextsDir(ctx.userId);
    const absByRel = new Map<string, string>();
    for (const rel of list) {
      const abs = path.join(contextsRoot, rel);
      try {
        if (fs.existsSync(abs) && fs.statSync(abs).isFile()) absByRel.set(rel, abs);
      } catch { /* 跳过不可读项 */ }
    }
    if (!absByRel.size) return { ok: false, error: 'selected files not found' };
    const r = await spaceImport.importFilesIntoSpace(ctx.userId, spaceId, absByRel);
    if (r.ok === false) return { ok: false, error: r.error };
    return { ok: true, scanned: r.scanned, imported: r.imported, files: r.files };
  },

  'spaces.files.createText': async ({ spaceId, name }, ctx) => {    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return spaceFiles.createSpaceTextFile(ctx.userId, spaceId, name);
  },

  'spaces.files.readText': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return spaceFiles.readSpaceTextFile(ctx.userId, spaceId, name);
  },

  'spaces.files.updateText': async ({ spaceId, name, content }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (typeof content !== 'string') throw new Error('missing content');
    return spaceFiles.updateSpaceTextFile(ctx.userId, spaceId, name, content);
  },

  'spaces.files.rename': async ({ spaceId, oldName, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof oldName !== 'string' || !oldName) throw new Error('invalid oldName');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return spaceFiles.renameSpaceFile(ctx.userId, spaceId, oldName, name);
  },

  'spaces.files.delete': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    return spaceFiles.deleteSpaceEntry(ctx.userId, spaceId, name, { recycle: true, assertCurrent });
  },

  'library.transfer': async (payload, ctx) => {
    return libraryTransfer.transferLibraryEntries(ctx.userId, payload);
  },

  'spaces.files.absPath': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    const r = await spaceFiles.resolveSpaceFileAbsPath(ctx.userId, spaceId, name);
    if (!r.ok) return { ok: false, error: (r as { error?: string }).error || 'failed' };
    return { ok: true, path: r.absPath, kind: r.kind };
  },

  'spaces.files.image': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return spaceFiles.readSpaceImage(ctx.userId, spaceId, name);
  },

  'spaces.files.docxHtml': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    return spaceFiles.readSpaceDocxHtml(ctx.userId, spaceId, name);
  },

  'spaces.files.status': async ({ spaceId, skipReconcile }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    // 快照先行：状态/文件列表直接读向量库（毫秒级），全量磁盘 reconcile
    // 放后台补跑（in-flight 合并），不阻塞页签打开。状态变化经
    // space.kb.events 实时推送，reconcile 结果并非首屏依赖。
    if (!skipReconcile) {
      void spaceLibraryIndexer.reconcile(ctx.userId, spaceId).catch((err) => {
        log.warn('background space library reconcile failed', {
          space_id: spaceId,
          error: (err as Error)?.message || String(err),
        });
      });
    }
    const summary = spaceLibraryIndexer.statusSummary(ctx.userId, spaceId);
    const files = spaceLibraryIndexer.listFiles(ctx.userId, spaceId).map((r) => ({
      name: r.rel_path,
      path: r.rel_path,
      kind: r.kind,
      status: r.status,
      chunks: r.chunks,
      bytes: r.bytes,
      mtime: r.mtime,
      error: r.error || undefined,
    }));
    return { summary, files, reconcile: null };
  },

  'spaces.files.reconcile': async ({ spaceId }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    const result = await spaceLibraryIndexer.reconcile(ctx.userId, spaceId);
    return { result };
  },

  'spaces.files.reprocess': async ({ spaceId, name }, ctx) => {
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (!await spaces.spaceExists(ctx.userId, spaceId)) throw new Error('not_found');
    spaceLibraryIndexer.enqueue(ctx.userId, spaceId, name, 'upsert', { force: true });
    return { ok: true, name };
  },

  'autoTasks.list': async ({ projectId } = {}, ctx) => {
    const opts: { projectId?: string | null } = {};
    if (projectId === null) opts.projectId = null;
    else if (typeof projectId === 'string' && projectId) opts.projectId = projectId;
    const tasks = await autoTasks.listTasksForDisplay(ctx.userId, opts);
    return { tasks };
  },

  'autoTasks.create': async ({ id, content, message_parts, schedule, title, enabled, recipient, skill, connector, project_id, attachments, template_origin, requirements, personal_bot }, ctx) => {
    const result = await autoTasks.createTask(ctx.userId, {
      // S5：模板任务来源与依赖声明；形状由 features 侧校验，这里只透传。
      ...(template_origin && typeof template_origin === 'object' ? { template_origin } : {}),
      ...(requirements && typeof requirements === 'object' ? { requirements } : {}),
      ...(typeof id === 'string' && id ? { id } : {}),
      content: typeof content === 'string' ? content : '',
      message_parts: Array.isArray(message_parts) ? message_parts : undefined,
      schedule,
      title: typeof title === 'string' ? title : undefined,
      enabled: enabled !== false,
      recipient: recipient && typeof recipient === 'object' ? recipient : undefined,
      skill: skill && typeof skill === 'object' ? skill : undefined,
      connector: connector && typeof connector === 'object' ? connector : undefined,
      project_id: typeof project_id === 'string' ? project_id : undefined,
      // 个人 Bot 例程的可选配置段；形状与取值由 features 侧校验。
      ...(personal_bot && typeof personal_bot === 'object' ? { personal_bot } : {}),
      attachments: Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : undefined,
    });
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { task: result.task };
  },

  'autoTasks.allocateDraftId': async () => {
    return { id: autoTasks.allocateDraftTaskId() };
  },

  // Current device fingerprint — { id: <MAC>, name: <hostname> }. Renderer
  // uses this to decide which task rows are "本机" (matches MAC) vs. show
  // the device_name from the task as-is (other devices).
  'autoTasks.currentDevice': async () => {
    const d = autoTasks.getCurrentDevice();
    return { device: { id: d.id, name: d.name } };
  },

  'autoTasks.attachments.list': async ({ taskId } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    return { items: await autoTasks.listAttachments(ctx.userId, taskId) };
  },

  'autoTasks.attachments.upload': async ({ taskId, name, dataBase64 }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    if (typeof dataBase64 !== 'string') throw new Error('invalid data');
    const buf = Buffer.from(dataBase64, 'base64');
    const res = await autoTasks.uploadAttachment(ctx.userId, taskId, name, buf);
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.attachContext': async ({ taskId, relPath } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('missing relPath');
    const absPath = contexts.resolveContextFileAbsPath(relPath);
    const st = fs.statSync(absPath);
    if (!st.isFile()) throw new Error('not_a_file');
    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(absPath),
      fs.readFileSync(absPath),
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.attachProjectFile': async ({ taskId, projectId, name } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (!safeId(projectId)) throw new Error('invalid projectId');
    if (typeof name !== 'string' || !name.trim()) throw new Error('missing name');
    const resolved = await spaceFiles.resolveSpaceFileAbsPath(ctx.userId, projectId, name);
    if (!resolved.ok) throw new Error((resolved as { error?: string }).error || 'not_found');
    const st = fs.statSync(resolved.absPath);
    if (!st.isFile()) throw new Error('not_a_file');
    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(resolved.absPath),
      fs.readFileSync(resolved.absPath),
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.import': async (payload = {}, ctx) => {
    const taskId = (payload as any)?.taskId;
    const sourcePath = (payload as any)?.path;
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('missing path');

    const norm = path.resolve(sourcePath);
    const allowedRoots = await _ipcFileSandboxAllowedRoots(ctx.userId, payload);
    if (!isPathAllowed(norm, allowedRoots)) {
      throw new Error('path is outside the user workspace');
    }

    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error('file not found'); }
    if (!st.isFile()) throw new Error('file not found');

    const displayName = typeof (payload as any)?.name === 'string' && (payload as any).name.trim()
      ? (payload as any).name.trim()
      : path.basename(norm);
    const ext = path.extname(displayName).replace(/^\./, '').toLowerCase();
    if (!CHAT_PICK_EXTENSIONS.includes(ext)) throw new Error('unsupported_format');

    const res = await autoTasks.uploadAttachment(
      ctx.userId,
      taskId,
      path.basename(displayName),
      fs.readFileSync(norm),
    );
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { name: res.name };
  },

  'autoTasks.attachments.pickAndUpload': async ({ taskId } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    const picked = await _pickLocalFiles('Choose files', CHAT_PICK_EXTENSIONS, true);
    const items: string[] = [];
    const failed: Array<{ name: string; error: string }> = [];
    for (const filePath of picked) {
      const name = path.basename(filePath);
      try {
        const buf = fs.readFileSync(filePath);
        const res = await autoTasks.uploadAttachment(ctx.userId, taskId, name, buf);
        if (res.ok) items.push(res.name);
        else failed.push({ name, error: (res as any).error });
      } catch (err) {
        failed.push({ name, error: (err as Error)?.message || String(err) });
      }
    }
    return { items, failed };
  },

  'autoTasks.attachments.delete': async ({ taskId, name }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (typeof name !== 'string' || !name) throw new Error('invalid name');
    await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `${(findAutoTaskLocation(ctx.userId, taskId) || globalAutoTaskLocation(ctx.userId, taskId)).attachmentsRelBase}/${name}`,
      'attachment',
    );
    const res = await autoTasks.deleteAttachment(ctx.userId, taskId, name);
    return { deleted: res.ok };
  },

  'autoTasks.update': async ({ taskId, updates }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (!updates || typeof updates !== 'object') throw new Error('invalid updates');
    const result = await autoTasks.updateTask(ctx.userId, taskId, updates as any);
    if (!result.ok) throw new Error((result as { error: string }).error);
    return { task: result.task };
  },

  'autoTasks.delete': async ({ taskId }, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    await recycleBin.createAppRecycleBatchForAutoTask(ctx.userId, taskId);
    const res = await autoTasks.deleteTask(ctx.userId, taskId);
    return { deleted: res.ok };
  },

  'autoTasks.setEnabled': setAutoTaskEnabled,

  'autoTasks.runNow': async ({ taskId, requestId } = {}, ctx) => {
    if (typeof taskId !== 'string' || !taskId) throw new Error('invalid taskId');
    if (requestId !== undefined && (typeof requestId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(requestId))) throw new Error('invalid requestId');
    return autoTasks.runTaskNow(ctx.userId, taskId, requestId === undefined ? undefined : { requestId });
  },

  // S5 Hub 模板：列表 / 详情走模板目录（映射层在 features 内），依赖检查走 template_refs。
  'templates.catalog.list': async ({ type } = {}, ctx) => {
    if (type !== 'workspace' && type !== 'task') throw new Error('invalid template type');
    return templateCatalog.listTemplates(ctx.userId, type);
  },

  'templates.catalog.detail': async ({ type, template_id } = {}, ctx) => {
    if (type !== 'workspace' && type !== 'task') throw new Error('invalid template type');
    if (typeof template_id !== 'string' || !template_id || template_id.length > 128) throw new Error('invalid template_id');
    return templateCatalog.getTemplateDetail(ctx.userId, type, template_id);
  },

  'templates.refs.resolve': async ({ refs, connector_types } = {}, ctx) => {
    if (!Array.isArray(refs) || refs.length > 100) throw new Error('invalid refs');
    for (const r of refs) {
      if (!r || typeof r !== 'object' || typeof r.source !== 'string' || typeof r.kind !== 'string'
        || typeof r.id !== 'string' || !r.id || r.id.length > 128) throw new Error('invalid ref');
    }
    const types = connector_types === undefined ? [] : connector_types;
    if (!Array.isArray(types) || types.length > 50 || types.some((t: unknown) => typeof t !== 'string' || !t || t.length > 64)) {
      throw new Error('invalid connector_types');
    }
    const result = templateRefs.resolveTemplateRequirements(ctx.userId, refs, types, marketplace.currentAppVersion());
    return { ...result, items: result.items.map(item => templateRefs.canInstallPackagedTemplateRef(item)
      ? { ...item, packaged_install: true } : item) };
  },

  'templates.refs.installPackaged': async ({ refs } = {}, ctx) => {
    if (!Array.isArray(refs) || refs.length > 100 || refs.some(ref => !ref || ref.source !== 'builtin'
      || !['role_template', 'agent', 'skill', 'builtin_capability'].includes(ref.kind) || !safeId(ref.id))) {
      throw new Error('invalid packaged template refs');
    }
    const account = captureSessionAccountGuard(ctx.userId);
    await templateRefs.installPackagedTemplateRefs(ctx.userId, refs, marketplace.currentAppVersion(), account);
    return { installed: true };
  },

  // ── Group chat (replaces legacy conversations.send / .stream / .markFormSubmitted) ──
  // 任务级引用合并（@ 产物/资产 → task_references）已下沉到 groupChat.send() 核心——
  // conversations.sendStream（标准 composer 实际走的流式路径）与 groupChat.send 都汇聚
  // 到那里，引用才能随消息发出。这里只做参数透传。
  [groupChatSendContract.channel]: async (payload, ctx) => {
    const request = groupChatSendContract.request.safeParse(payload);
    const { cid, content, attachments, use_selections, references, recipient_agent_id, recipient_origin, submit_request_id, exclude_from_learning } = (request.success ? request.data : payload) as any;
    if (exclude_from_learning !== undefined && typeof exclude_from_learning !== 'boolean') throw new Error('invalid task learning choice');
    if (submit_request_id !== undefined && (typeof submit_request_id !== 'string' || !safeId(submit_request_id))) throw new Error('invalid submit request id');
    if (!safeId(cid)) throw new Error('invalid cid');
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string') : [];
    const useSelections = Array.isArray(use_selections) ? use_selections : [];
    const refs = Array.isArray(references) ? references : [];
    if ((recipient_agent_id !== undefined || recipient_origin !== undefined)
      && (typeof recipient_agent_id !== 'string' || !safeId(recipient_agent_id)
        || !_isRecipientOrigin(recipient_origin))) {
      throw new Error('invalid recipient route');
    }
    const sent = await groupChat.send({
      userId: ctx.userId, cid, text,
      ...(exclude_from_learning === true ? {exclude_from_learning:true} : {}),
      ...(submit_request_id ? {submit_request_id} : {}),
      ...(atts.length ? { attachments: atts } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(refs.length ? { references: refs } : {}),
      ...(recipient_agent_id ? {recipient_agent_id, recipient_origin} : {}),
    });
    if (sent.ok && recipient_agent_id) {
      void recordAgentSessionStarts({ agentIds: [recipient_agent_id], cid, userId: ctx.userId });
    }
    return groupChatSendContract.result.parse(sent);
  },

  'companionRepro.getState': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, state: await companionRepro.readCompanionReproStateOrCreate(ctx.userId, cid) };
  },

  'companionRepro.saveDraft': async (payload, ctx) => {
    const cid = payload?.cid;
    if (!safeId(cid)) throw new Error('invalid cid');
    const draft = payload?.draft || {};
    const workspacePath = typeof draft.workspace_path === 'string' ? path.resolve(draft.workspace_path) : '';
    if (!workspacePath) throw new Error('missing workspace path');
    if (!isPathAllowed(workspacePath, await _ipcFileSandboxAllowedRoots(ctx.userId, payload))) {
      throw new Error('path is outside the user workspace');
    }
    const state = await companionRepro.saveDraft(ctx.userId, cid, {
      paper_title: typeof draft.paper_title === 'string' ? draft.paper_title.trim() : undefined,
      paper_selection: String(draft.paper_selection || '').trim(),
      repo_url: String(draft.repo_url || '').trim(),
      commit: String(draft.commit || '').trim(),
      workspace_path: workspacePath,
      user_intent: String(draft.user_intent || '').trim(),
    });
    return { ok: true, state };
  },

  'companionRepro.submitGuideMessage': async ({ cid, text }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, state: await companionRepro.submitGuideMessage(ctx.userId, cid, String(text || '')) };
  },

  'companionRepro.generateProjectContext': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, project_context: await companionRepro.generateProjectContext(ctx.userId, cid) };
  },

  'companionRepro.applyProjectContextRevision': async ({ cid, before, after, reason }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, project_context: await companionRepro.applyProjectContextRevision(ctx.userId, cid, {
      before: String(before || '').trim(),
      after: String(after || '').trim(),
      reason: String(reason || '').trim(),
    }) };
  },

  'companionRepro.generateTaskContract': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, task_contract: await companionRepro.generateTaskContract(ctx.userId, cid) };
  },

  'companionRepro.confirmTaskContract': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, task_contract: await companionRepro.confirmTaskContract(ctx.userId, cid, ctx.userId) };
  },

  'companionRepro.startExecution': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const result = await companionRepro.startExecution(ctx.userId, cid, {
      send: async ({ text }) => {
        const sent = await groupChat.send({ userId: ctx.userId, cid, text });
        return sent?.ok ? { ok: true } : { ok: false, error: String((sent as any)?.error || 'send_failed') };
      },
    });
    if (result.ok) return { ok: true, execution: result.execution };
    return { ok: false, error: 'error' in result ? result.error : 'start_failed' };
  },

  'companionRepro.readEvidence': async ({ cid, limit }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return { ok: true, events: await companionRepro.readEvidence(ctx.userId, cid, Number(limit) || 50) };
  },

  'p3394.validation.scan': async ({ skillId, target }, ctx) => {
    if (!safeId(skillId)) throw new Error('invalid skill id');
    if (target !== 'installed-skill') throw new Error('unsupported validation target');
    const skillDir = userMarketplaceSkillDir(ctx.userId, skillId);
    return { ok: true, validation: await p3394.runSkillValidation(ctx.userId, {
      skillId, target, skillDir, allowedRoots: [skillDir], boundary: 'static',
    }) };
  },

  'p3394.validation.read': async ({ validationId }, ctx) => {
    if (!safeId(validationId)) throw new Error('invalid validation id');
    return { ok: true, validation: await p3394.readSkillValidation(ctx.userId, validationId) };
  },

  'p3394.execution.list': async (_args, ctx) => {
    return { ok: true, executions: await executionRecords.list(ctx.userId) };
  },

  'p3394.execution.read': async ({ executionId }, ctx) => {
    if (!safeId(executionId)) throw new Error('invalid execution id');
    return { ok: true, execution: await executionRecords.read(ctx.userId, executionId) };
  },

  'p3394.contextReuseReceipt.read': async ({ executionId }, ctx) => {
    if (!safeId(executionId)) throw new Error('invalid execution id');
    return { ok: true, receipt: await p3394.readReceipt(ctx.userId, executionId) };
  },

  // P3394 Bridge inbound port. The renderer may initiate an
  // operation, but the sender identity is always rewritten to the local
  // agent by P3394IpcChannel.handleInbound — a renderer can never declare an
  // Agent identity or capability.
  'p3394.bridge.inbound': async (args, _ctx) => {
    if (!args || typeof args !== 'object' || !('envelope' in args)) {
      return { ok: false, error: 'invalid bridge inbound request' };
    }
    const result = p3394BridgeIpcPort.handleInbound((args as { envelope: unknown }).envelope);
    if (result.ok === false) {
      return { ok: false, error: result.error.message };
    }
    return { ok: true, accepted: true, channel_id: p3394BridgeIpcPort.channel_id };
  },

  // ── Workbench: complex-delivery Workspace ─────────────────────
  // The gate decides whether the renderer may paint the Workspace body at
  // all ("未达Gate不得展示空Workspace"). The skill tree is resolved here from
  // the installed skill roots rather than accepted from the renderer, so a
  // caller cannot point a baseline check at an arbitrary directory.

  'workbench.baseline.freeze': async ({ assetId, version, source, evaluationContractRef }, ctx) => {
    if (!safeId(assetId)) throw new Error('invalid asset id');
    const skillDir = _resolveWorkbenchSkillDir(ctx.userId, assetId);
    if (!skillDir) throw new Error('skill not found');
    return {
      ok: true,
      baseline: await workbench.freezeBaseline(ctx.userId, {
        assetId,
        version: String(version || ''),
        skillDir,
        allowedRoots: [skillDir],
        source,
        ...(evaluationContractRef ? { evaluationContractRef: String(evaluationContractRef) } : {}),
      }),
    };
  },

  'workbench.baseline.list': async (_args, ctx) => {
    return { ok: true, baselines: await workbench.listBaselines(ctx.userId) };
  },

  'workbench.baseline.verify': async ({ baselineId }, ctx) => {
    if (!safeId(baselineId)) throw new Error('invalid baseline id');
    const baseline = await workbench.readBaseline(ctx.userId, baselineId);
    const skillDir = _resolveWorkbenchSkillDir(ctx.userId, baseline.skill_ref.asset_id);
    if (!skillDir) return { ok: true, result: { ok: false, reason: 'unreadable' } };
    return {
      ok: true,
      result: await workbench.verifyBaseline(ctx.userId, baselineId, skillDir, [skillDir]),
    };
  },

  'workbench.gate.evaluate': async ({ baselineId, receiptExecutionId }, ctx) => {
    if (!safeId(baselineId)) throw new Error('invalid baseline id');
    if (!safeId(receiptExecutionId)) throw new Error('invalid execution id');
    const baseline = await workbench.readBaseline(ctx.userId, baselineId);
    const skillDir = _resolveWorkbenchSkillDir(ctx.userId, baseline.skill_ref.asset_id)
      || userMarketplaceSkillDir(ctx.userId, baseline.skill_ref.asset_id);
    return {
      ok: true,
      decision: await workbench.evaluateWorkspaceGate(ctx.userId, {
        baselineId,
        skillDir,
        allowedRoots: [skillDir],
        receiptExecutionId,
      }),
    };
  },

  'p3394.behaviorContrast.start': async ({ contrastId, receiptExecutionId, task, attachmentIds, conversationId, agentId, executionKind }, ctx) => {
    if (contrastId !== undefined && !safeId(contrastId)) throw new Error('invalid contrast id');
    if (!safeId(receiptExecutionId) || !safeId(conversationId)) throw new Error('invalid behavior contrast scope');
    if (agentId !== undefined && !safeId(agentId)) throw new Error('invalid agent id');
    if (!Array.isArray(attachmentIds)) throw new Error('invalid attachment ids');
    const contrast = await p3394.runConfiguredBehaviorContrast(ctx.userId, {
      ...(contrastId ? { contrastId } : {}),
      receiptExecutionId,
      task: boundedText(task, 'task', 100_000),
      attachmentIds,
      conversationId,
      ...(agentId ? { agentId } : {}),
      executionKind,
    });
    return { ok: true, contrast };
  },

  'p3394.behaviorContrast.read': async ({ contrastId }, ctx) => {
    if (!safeId(contrastId)) throw new Error('invalid contrast id');
    return { ok: true, contrast: await p3394.readBehaviorContrast(ctx.userId, contrastId) };
  },

  'p3394.listWakeRequests': async ({ cid }, ctx) => {
    // 控制中心：cid 可选——不传返回全量（跨会话待审批聚合），
    // 传了按会话过滤（会话内审批卡原行为）。
    if (cid !== undefined && !safeId(cid)) throw new Error('invalid cid');
    return { ok: true, requests: await p3394.listWakeRequests(ctx.userId, cid) };
  },

  'p3394.decideWakeRequest': async ({ cid, requestId, decision, reason }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (!safeId(requestId)) throw new Error('invalid request id');
    if (decision !== 'approve' && decision !== 'reject') throw new Error('invalid decision');
    const request = await p3394.getWakeRequest(ctx.userId, requestId);
    if (!request || request.conversation_id !== cid) throw new Error('wake request not found');
    const kstarProjectionError = await ensureKstarWakeProjectionConfirmed(ctx.userId, cid, requestId, decision, request);
    if (kstarProjectionError) return kstarProjectionError;
    const result = await p3394.decideWakeRequest(ctx.userId, {
      requestId,
      decision,
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}),
    });
    if (decision === 'reject' && request.dispatch_payload.run_id) {
      await groupChat.reconcileRun(ctx.userId, cid, request.dispatch_payload.run_id);
    }
    return result;
  },

  // 运维：把被隔离的 outbox 记录放回重放集（隔离可逆，不必手改 JSONL）。
  'p3394.requeueIsolatedOutbox': async ({ messageId }, _ctx) => {
    if (typeof messageId !== 'string' || !messageId) throw new Error('invalid messageId');
    return { requeued: outboxRequeueIsolated(messageId) };
  },

  'p3394.listProtocolEvents': async ({ cid, spaceId, view }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (spaceId !== undefined && !safeId(spaceId)) throw new Error('invalid spaceId');
    if (view !== undefined && view !== 'summary') throw new Error('invalid protocol event view');
    return { ok: true, protocol_events: await p3394.listP3394ProtocolEvents(ctx.userId, cid, { spaceId, view }) };
  },


  // 候选出 IPC 一律带 capability：渲染层不再自己解释 raw status。能力是 DTO
  // 投影，不写回存储（落盘记录仍是纯候选记录）。
  // 候选读模型：`view:'review-queue'`（认知面板专用）——
  // 服务端裁成待处理队列（可操作候选全量 + 已稍后处理全量 + 终态/处理记录
  // 限量），并对记录做视图白名单投影（16 个零消费字段不出 IPC；capabilities
  // 整体保留——会话抽屉等不传 view 的调用方仍是全量全形状）。粗滤口径只须
  // 保证「渲染层要显示的都给了」：等待/来源已删/证据不足都出自可操作域，
  // 细分（broken/weak/ready）仍由渲染层按 capabilities 做。
  'recall.candidates.list': async ({ view } = {}, ctx) => ({
    ok: true,
    candidates: await (async () => {
      const all = await recallCandidates.listRecallCandidates(ctx.userId);
      // 冲突是跨候选判断，只有全量读口算得出来。不传的话列表会说"能确认"，
      // 而晋升闸门按同一批数据判冲突并拒绝——又是一次假审批。
      const conflicts = recallCandidates.recallCandidateConflictingTypes(all);
      const withDetails = await Promise.all(all.map(candidate => recallCandidates.withRecallCandidateProcessingDetails(ctx.userId, candidate)));
      const withCaps = withDetails.map((candidate) => withRecallCandidateCapabilities(candidate, conflicts.get(candidate.id)));
      if (view === 'activity-queue') return projectReviewQueueCandidates(projectActivityCandidates(withCaps, await (await import('../features/cognition/knowledge-service')).listKnowledgeRecords(ctx.userId)), true);
      if (view === 'review-queue') return projectReviewQueueCandidates(withCaps);
      return withCaps;
    })(),
  }),

  'recall.sources.list': async ({ kinds, conversationId, limit } = {}, ctx) => {
    if (kinds !== undefined && (
      !Array.isArray(kinds)
      || kinds.length > recallSources.COGNITION_CATALOG_KINDS.length
      || kinds.some((kind) => !recallSources.COGNITION_CATALOG_KINDS.includes(kind))
    )) throw new Error('invalid cognition source kinds');
    if (conversationId !== undefined && !safeId(conversationId)) throw new Error('invalid conversation id');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('invalid source limit');
    return {
      ok: true,
      sources: await recallSources.listCognitionSources(ctx.userId, {
        ...(kinds !== undefined ? { kinds } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    };
  },

  'recall.sources.pause': async ({ kind, sourceId } = {}, ctx) => {
    if (!recallSources.COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) {
      throw new Error('invalid cognition source');
    }
    return { ok: true, control: await recallSources.pauseCognitionSource(ctx.userId, kind, sourceId) };
  },

  'recall.sources.resume': async ({ kind, sourceId } = {}, ctx) => {
    if (!recallSources.COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) {
      throw new Error('invalid cognition source');
    }
    return { ok: true, control: await recallSources.resumeCognitionSource(ctx.userId, kind, sourceId) };
  },

  'recall.sources.retry': async ({ kind, sourceId } = {}, ctx) => {
    if (!recallSources.COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) {
      throw new Error('invalid cognition source');
    }
    return { ok: true, control: await recallSources.retryCognitionSource(ctx.userId, kind, sourceId) };
  },

  'recall.sources.reconnect': async ({ kind, sourceId } = {}, ctx) => {
    if (!recallSources.COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) {
      throw new Error('invalid cognition source');
    }
    return { ok: true, control: await recallSources.reconnectCognitionSource(ctx.userId, kind, sourceId) };
  },

  'recall.sources.removeImpact': async ({ kind, sourceId } = {}, ctx) => {
    if (!recallSources.COGNITION_CATALOG_KINDS.includes(kind) || !safeId(sourceId)) {
      throw new Error('invalid cognition source');
    }
    return { ok: true, impact: await recallSources.previewCognitionSourceRemoval(ctx.userId, kind, sourceId) };
  },

  'recall.sources.remove': async ({ kind, sourceId, revokeAssets } = {}, ctx) => {
    if (
      !recallSources.COGNITION_CATALOG_KINDS.includes(kind)
      || !safeId(sourceId)
      || typeof revokeAssets !== 'boolean'
    ) throw new Error('invalid cognition source removal');
    return {
      ok: true,
      result: await recallSources.removeCognitionSource(ctx.userId, kind, sourceId, revokeAssets),
    };
  },

  'recall.views.list': async ({ purpose, workspaceId, includeExpired, limit } = {}, ctx) => {
    if (purpose !== undefined && purpose !== 'conversation_capture' && purpose !== 'task_context') throw new Error('invalid recall view purpose');
    if (workspaceId !== undefined && !safeId(workspaceId)) throw new Error('invalid workspace id');
    if (includeExpired !== undefined && typeof includeExpired !== 'boolean') throw new Error('invalid include expired');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('invalid recall view limit');
    return {
      ok: true,
      views: await recallViews.listRecallViews(ctx.userId, {
        ...(purpose !== undefined ? { purpose } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(includeExpired !== undefined ? { includeExpired } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    };
  },

  'recall.views.read': async ({ viewId } = {}, ctx) => {
    if (!safeId(viewId)) throw new Error('invalid recall view id');
    return { ok: true, view: await recallViews.readRecallView(ctx.userId, viewId) };
  },

  'recall.teaching.list': async ({ conversationId, status, limit } = {}, ctx) => {
    if (conversationId !== undefined && !safeId(conversationId)) throw new Error('invalid conversation id');
    if (status !== undefined && status !== 'active' && status !== 'revoked') throw new Error('invalid teaching status');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('invalid teaching limit');
    // `signals` 保留原字段名（既有调用方按它读），另给 `total`——它是满足查询
    // 条件的真实条数，不受 limit 影响。「待我处理」的「教学回执」指标此前取
    // `signals.length`，超过 limit 就是个错数字，且错得不可见。
    const page = await recallTeaching.listUserTeachingSignalPage(ctx.userId, {
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(status !== undefined ? { status } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    return { ok: true, signals: page.items, total: page.total };
  },

  'recall.teaching.revoke': async ({ signalId } = {}, ctx) => {
    if (!safeId(signalId)) throw new Error('invalid teaching signal id');
    return { ok: true, signal: await recallTeaching.revokeUserTeachingSignal(ctx.userId, signalId) };
  },

  'recall.captures.list': async ({ limit, statuses, executionPolicy, cursor, scope } = {}, ctx) => {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('invalid recall capture limit');
    const validStatuses = new Set([
      'waiting', 'waiting_quiet', 'waiting_completion', 'waiting_manual', 'scheduled', 'queued', 'extracting', 'paused',
      'review_ready', 'writing', 'completed', 'no_candidate', 'configuration_required', 'failed', 'cancelled',
    ]);
    if (statuses !== undefined && (
      !Array.isArray(statuses)
      || statuses.length > validStatuses.size
      || statuses.some((status) => typeof status !== 'string' || !validStatuses.has(status))
    )) throw new Error('invalid recall capture statuses');
    if (executionPolicy !== undefined && !['smart', 'immediate', 'nightly', 'manual'].includes(executionPolicy)) {
      throw new Error('invalid recall capture execution policy');
    }
    if (cursor !== undefined && (typeof cursor !== 'string' || !cursor || cursor.length > 500)) {
      throw new Error('invalid recall capture cursor');
    }
    if (scope !== undefined && scope !== 'visible' && scope !== 'all') {
      throw new Error('invalid recall capture scope');
    }
    const page = await recallCaptures.queryRecallCaptures(ctx.userId, {
      ...(limit === undefined ? {} : { limit }),
      ...(statuses === undefined ? {} : { statuses }),
      ...(executionPolicy === undefined ? {} : { executionPolicy }),
      ...(cursor === undefined ? {} : { cursor }),
      ...(scope === undefined ? {} : { scope }),
    });
    return { ok: true, ...page };
  },

  'recall.captures.read': async ({ captureId } = {}, ctx) => {
    if (!safeId(captureId)) throw new Error('invalid recall capture id');
    return { ok: true, capture: await recallCaptures.readRecallCaptureWorkflow(ctx.userId, captureId) };
  },

  'recall.captures.context': async ({ captureId } = {}, ctx) => {
    if (!safeId(captureId)) throw new Error('invalid recall capture id');
    return { ok: true, context: await recallCaptures.readRecallCaptureContext(ctx.userId, captureId) };
  },

  // 族改名：从锚资产起按 same_family 连通分量批量写。
  'kstar.nightly.status': async (_input, ctx) => {
    const { readNightlyStatus } = await import('../features/kstar/nightly-evolution');
    const status = await readNightlyStatus(ctx.userId);
    const [model, runtime] = await Promise.all([
      auth.getConfigForUser(ctx.userId),
      recallCaptures.readRecallCaptureModelRuntime(ctx.userId),
    ]);
    const { readRecallCaptureModelSelection } = await import('../features/recall/capture-model-selection');
    return {
      ok: true,
      now: new Date().toISOString(),
      ...status,
      capabilities: { autoApproval: false },
      modelSelection: await readRecallCaptureModelSelection(ctx.userId, status.settings.modelCandidates),
      model: { ...model, configured: runtime.apiConfigured, ...runtime },
    };
  },

  'kstar.nightly.run.read': async ({ runId } = {}, ctx) => {
    if (typeof runId !== 'string' || !safeId(runId)) throw new Error('invalid kstar nightly run id');
    const { readNightlyRun } = await import('../features/kstar/nightly-evolution');
    const run = await readNightlyRun(ctx.userId, runId);
    if (!run) throw new Error('kstar nightly run not found');
    return { ok: true, run };
  },

  'kstar.nightly.settings.update': async (input = {}, ctx) => {
    const settings = await recallCaptureSettings.updateRecallCaptureSettings(ctx.userId, input);
    const { readRecallCaptureModelSelection } = await import('../features/recall/capture-model-selection');
    const { notifyCognitionWrite } = await import('../features/recall/store-events');
    notifyCognitionWrite(ctx.userId, 'evolution-nightly', 'update');
    return {
      ok: true,
      settings,
      modelSelection: await readRecallCaptureModelSelection(ctx.userId, settings.modelCandidates),
    };
  },

  'kstar.nightly.run': async (_input, ctx) => {
    const { startNightlyEvolution } = await import('../features/kstar/nightly-evolution');
    const { createNightlyRunOptions } = await import('../features/kstar/nightly-authorization');
    const started = await startNightlyEvolution(ctx.userId, 'manual', await createNightlyRunOptions(ctx.userId));
    return { ok: true, accepted: started.accepted, runId: started.runId, reason: started.reason };
  },

  'kstar.nightly.stop': async (_input, ctx) => {
    const { stopKstarNightlyEvolution, activeNightlyRunId } = await import('../features/kstar/nightly-evolution');
    const runId = activeNightlyRunId(ctx.userId);
    const stopping = stopKstarNightlyEvolution(ctx.userId);
    return { ok: true, stopping, runId };
  },

  'recall.candidates.read': async ({ candidateId } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    return { ok: true, candidate: withRecallCandidateCapabilities(await recallCandidates.withRecallCandidateProcessingDetails(ctx.userId, await recallCandidates.readRecallCandidate(ctx.userId, candidateId))) };
  },

  // 逐条历史按当前用户和已存在候选寻址，不接受任意账本 target_ref。
  'recall.reviewEvidence.read': async ({ candidateId, assetId } = {}, ctx) => {
    const { readReviewEvidence } = await import('../features/recall/review-evidence');
    return { ok: true, items: await readReviewEvidence(ctx.userId, { candidateId, assetId }) };
  },

  'recall.candidates.history': async ({ candidateId } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    await recallCandidates.readRecallCandidate(ctx.userId, candidateId);
    const { listReviewDecisions } = await import('../features/cognition/review-decision');
    const decisions = await listReviewDecisions(ctx.userId, `recall_candidate:${candidateId}`);
    return { ok: true, items: decisions.map(item => ({
      decision_id: item.decision_id, decision_type: item.decision_type,
      actor: item.actor, timestamp: item.timestamp, reason: item.reason,
      outcome: item.outcome, asset_id: item.asset_id,
    })) };
  },

  'recall.candidates.update': async ({ candidateId, judgment, value, evidenceSummary, summary, uncertainty, contentCategory, suggestedType, suggestedScope, suggestedAction, risk, sourceRefs, evidenceRefs, expiresAt, taskRunId, targetAssetId, scopePolicy, applicableWhen, forbiddenWhen } = {}, ctx) => {
    if (!safeId(candidateId) || typeof judgment !== 'string' || judgment.length > 4_000 || (value !== undefined && (typeof value !== 'string' || value.length > 4_000)) || (summary !== undefined && (typeof summary !== 'string' || summary.length > 1_000)) || (uncertainty !== undefined && (typeof uncertainty !== 'string' || uncertainty.length > 1_000)) || (suggestedType !== 'cognition' && suggestedType !== 'personal' && suggestedType !== 'rule' && suggestedType !== 'template' && suggestedType !== 'skill_method' && suggestedType !== 'fact') || typeof suggestedScope !== 'string' || suggestedScope.length > 500 || !Array.isArray(sourceRefs) || sourceRefs.length > 100) throw new Error('invalid recall candidate update');
    if (evidenceRefs !== undefined && (!Array.isArray(evidenceRefs) || evidenceRefs.length > 100)) throw new Error('invalid recall candidate evidence refs');
    if (evidenceSummary !== undefined && (typeof evidenceSummary !== 'string' || evidenceSummary.length > 4_000)) throw new Error('invalid recall candidate evidence summary');
    if (scopePolicy !== undefined && (!scopePolicy || typeof scopePolicy !== 'object' || Array.isArray(scopePolicy))) throw new Error('invalid recall candidate scope policy');
    if (suggestedAction !== undefined && !['create', 'update', 'limit_scope', 'pause', 'keep_current', 'reject'].includes(suggestedAction)) throw new Error('invalid recall candidate action');
    if (risk !== undefined && !['low', 'medium', 'high'].includes(risk)) throw new Error('invalid recall candidate risk');
    if (expiresAt !== undefined && (typeof expiresAt !== 'string' || !Number.isFinite(Date.parse(expiresAt)))) throw new Error('invalid recall candidate expiry');
    if (taskRunId !== undefined && !safeId(taskRunId)) throw new Error('invalid recall candidate task run id');
    if (targetAssetId !== undefined && !safeId(targetAssetId)) throw new Error('invalid recall candidate target asset id');
    if (applicableWhen !== undefined && (!Array.isArray(applicableWhen) || applicableWhen.length > 32)) throw new Error('invalid recall candidate applicable range');
    if (forbiddenWhen !== undefined && (!Array.isArray(forbiddenWhen) || forbiddenWhen.length > 32)) throw new Error('invalid recall candidate forbidden range');
    if (contentCategory !== undefined) requireContentCategory(contentCategory);
    const updatedCandidate = await recallCandidates.updateRecallCandidate(ctx.userId, candidateId, { judgment, ...(contentCategory !== undefined ? { contentCategory } : {}), ...(value !== undefined ? { value } : {}), ...(evidenceSummary !== undefined ? { evidenceSummary } : {}), ...(summary !== undefined ? { summary } : {}), ...(uncertainty !== undefined ? { uncertainty } : {}), suggestedType, suggestedScope, ...(suggestedAction !== undefined ? { suggestedAction } : {}), ...(risk !== undefined ? { risk } : {}), sourceRefs, ...(evidenceRefs !== undefined ? { evidenceRefs } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}), ...(taskRunId !== undefined ? { taskRunId } : {}), ...(targetAssetId !== undefined ? { targetAssetId } : {}), ...(scopePolicy !== undefined ? { scopePolicy } : {}), ...(applicableWhen !== undefined ? { applicableWhen } : {}), ...(forbiddenWhen !== undefined ? { forbiddenWhen } : {}) });
    const conflicts = recallCandidates.recallCandidateConflictingTypes(await recallCandidates.listRecallCandidates(ctx.userId));
    return { ok: true, candidate: withRecallCandidateCapabilities(updatedCandidate, conflicts.get(updatedCandidate.id)) };
  },



  'recall.candidates.recheckOntologyFormation': async ({ candidateId } = {}) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    throw Object.assign(
      new Error('旧版 6 表结构化本体形成提案已退役，请改用 ONTOLOGY.md 收件箱提案进行核对。'),
      { code: 'ontology_formation_retired' },
    );
  },

  'recall.candidates.reject': async ({ candidateId, note } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    if (note !== undefined && (typeof note !== 'string' || note.length > 1_000)) throw new Error('invalid recall candidate note');
    return { ok: true, candidate: withRecallCandidateCapabilities(await recallCandidates.withRecallCandidateProcessingDetails(ctx.userId, await recallCandidates.rejectRecallCandidate(ctx.userId, candidateId, note))) };
  },

  'recall.candidates.ignore': async ({ candidateId, note } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    if (note !== undefined && (typeof note !== 'string' || note.length > 1_000)) throw new Error('invalid recall candidate note');
    return { ok: true, candidate: withRecallCandidateCapabilities(await recallCandidates.withRecallCandidateProcessingDetails(ctx.userId, await recallCandidates.ignoreRecallCandidate(ctx.userId, candidateId, note))) };
  },

  'recall.candidates.defer': async ({ candidateId } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    return { ok: true, candidate: withRecallCandidateCapabilities(await deferRecallCandidate(ctx.userId, candidateId)) };
  },

  'recall.candidates.keepCurrent': async ({ candidateId, note } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    if (note !== undefined && (typeof note !== 'string' || note.length > 1_000)) throw new Error('invalid recall candidate note');
    return { ok: true, candidate: withRecallCandidateCapabilities(await recallCandidates.withRecallCandidateProcessingDetails(ctx.userId, await recallCandidates.keepCurrentRecallCandidate(ctx.userId, candidateId, note))) };
  },




  'recall.candidates.promote': async ({ candidateId, riskAcknowledged, profileTarget, forceCreateSimilar, confirmBaselineVersion } = {}, ctx) => {
    if (!safeId(candidateId)) throw new Error('invalid recall candidate id');
    const organization = await recallCandidates.readRecallCandidate(ctx.userId, candidateId);
    assertProductionCandidateTarget(ctx.userId, organization.proposalTarget);
    if (riskAcknowledged !== undefined && typeof riskAcknowledged !== 'boolean') throw new Error('invalid risk acknowledgment');
    if (forceCreateSimilar !== undefined && typeof forceCreateSimilar !== 'boolean') throw new Error('invalid force-create flag');
    // 旧客户端可能继续传显式重锚参数；只校验形状，不再参与资产写入。
    if (confirmBaselineVersion !== undefined
      && (typeof confirmBaselineVersion !== 'string' || !/^[0-9]{1,9}$/.test(confirmBaselineVersion))) {
      throw new Error('invalid confirm baseline version');
    }
    // 落点只有一个 opaque fieldRef（PO contract 生成）。IPC 层只做形状与长度
    // 校验，语义判定（模板存在/已安装/分节/字段/T-box）留给 PO 写入口——
    // 收归前这里逐字段校验 groupId+section+fieldName，等于在 IPC 层复述一遍
    // PO 的内部结构。
    if (profileTarget !== undefined) {
      if (!profileTarget || typeof profileTarget !== 'object' || Array.isArray(profileTarget)
        || typeof profileTarget.fieldRef !== 'string'
        || !safeId(profileTarget.fieldRef)
        || profileTarget.fieldRef.length > 512) {
        throw new Error('invalid personal profile target');
      }
    }
    const promoted = await recallCaptures.promoteRecallCaptureCandidate(ctx.userId, candidateId, {
      riskAcknowledged: riskAcknowledged === true,
      ...(forceCreateSimilar === true ? { forceCreateSimilar: true } : {}),
      ...(profileTarget ? { profileTarget: { fieldRef: profileTarget.fieldRef } } : {}),
      ...(confirmBaselineVersion ? { confirmBaselineVersion } : {}),
    });
    return {
      ok: true,
      ...promoted,
      ...(promoted.candidate ? { candidate: withRecallCandidateCapabilities(promoted.candidate) } : {}),
    };
  },

  // 资产读口统一走 canonical layer：出去的每一条必然是四类正式资产，
  // 渲染层不需要再自己辨真假。返回底层记录形状以保持读兼容。
  'recall.inspection.run': async (_args, ctx) => {
    const { runTwoHomesInspection } = await import('../features/cognition/two-homes-inspection');
    return { ok: true, run: await runTwoHomesInspection(ctx.userId, { trigger: 'manual' }) };
  },

  // 资产侧 KSTAR 溯源：证据区 kse 引用的批量摘要与单条复盘
  // 详情——此前 KSTAR 血统只在候选卡可见，确认后沉回数据层。
  'recall.kstar.episodes.summaries': async ({ ids } = {}, ctx) => {
    if (!Array.isArray(ids) || !ids.length || ids.length > 50 || ids.some((id) => typeof id !== 'string' || !safeId(id))) throw new Error('invalid kstar episode ids');
    const wanted = new Set(ids.map((id) => String(id)));
    const episodes = (await listKstarEpisodes(ctx.userId)).filter((episode) => wanted.has(String(episode.id)));
    return {
      ok: true,
      summaries: episodes.map((episode) => ({
        id: episode.id,
        goal: String(episode.t?.userGoal || '').slice(0, 120),
        status: String(episode.r?.status || ''),
        at: String(episode.createdAt || ''),
      })),
    };
  },
  'recall.skills.prepare': async ({ assetId } = {}, ctx) => {
    if (!safeId(assetId)) throw new Error('invalid recall asset id');
    return { ok: true, draft: await recallSkillDrafts.prepareRecallSkillDraft(ctx.userId, assetId) };
  },

  'recall.skills.confirm': async ({ assetId, draftHash } = {}, ctx) => {
    if (!safeId(assetId) || typeof draftHash !== 'string' || !/^[a-f0-9]{64}$/.test(draftHash)) {
      throw new Error('invalid recall skill confirmation');
    }
    return { ok: true, ...(await recallSkillDrafts.confirmRecallSkillDraft(ctx.userId, assetId, draftHash)) };
  },

  'recall.skills.decide': async ({ assetId, draftHash, decision } = {}, ctx) => {
    if (!safeId(assetId) || typeof draftHash !== 'string' || !/^[a-f0-9]{64}$/.test(draftHash)
      || (decision !== 'accept' && decision !== 'defer' && decision !== 'reject')) {
      throw new Error('invalid recall skill decision');
    }
    if (decision === 'accept') {
      return { ok: true, ...(await recallSkillDrafts.confirmRecallSkillDraft(ctx.userId, assetId, draftHash)) };
    }
    return { ok: true, draft: await recallSkillDrafts.decideRecallSkillDraft(ctx.userId, assetId, draftHash, decision) };
  },

  'recall.workspaceRefs.list': async ({ assetId } = {}, ctx) => { if (assetId !== undefined && !safeId(assetId)) throw new Error('invalid recall asset id'); return { ok: true, references: await recallWorkspaceRefs.listWorkspaceAssetReferences(ctx.userId, assetId) }; },
  'recall.workspaceRefs.add': async ({ assetId, workspaceId, scope, enabled } = {}, ctx) => { if (!safeId(assetId) || !safeId(workspaceId) || typeof scope !== 'string' || (enabled !== undefined && typeof enabled !== 'boolean')) throw new Error('invalid workspace reference'); return { ok: true, reference: await recallWorkspaceRefs.addWorkspaceAssetReference(ctx.userId, { assetId, workspaceId, scope, ...(enabled !== undefined ? { enabled } : {}) }) }; },
  'recall.workspaceRefs.update': async ({ id, scope, enabled } = {}, ctx) => { if (!safeId(id) || (scope !== undefined && typeof scope !== 'string') || (enabled !== undefined && typeof enabled !== 'boolean')) throw new Error('invalid workspace reference'); return { ok: true, reference: await recallWorkspaceRefs.updateWorkspaceAssetReference(ctx.userId, id, { ...(scope !== undefined ? { scope } : {}), ...(enabled !== undefined ? { enabled } : {}) }) }; },
  'recall.workspaceRefs.remove': async ({ id } = {}, ctx) => { if (!safeId(id)) throw new Error('invalid workspace reference id'); await recallWorkspaceRefs.removeWorkspaceAssetReference(ctx.userId, id); return { ok: true }; },

  'recall.projections.preview': async ({ taskRunId, projectId, workspaceId, purpose, taskText, authorization, expiresAt } = {}, ctx) => { if (!safeId(taskRunId) || (projectId !== undefined && !safeId(projectId)) || (workspaceId !== undefined && !safeId(workspaceId)) || typeof purpose !== 'string' || (taskText !== undefined && (typeof taskText !== 'string' || taskText.length > 2_000)) || (authorization !== undefined && authorization !== 'user_confirmed' && authorization !== 'workspace_policy' && authorization !== 'not_required') || (expiresAt !== undefined && typeof expiresAt !== 'string')) throw new Error('invalid recall projection'); return { ok: true, projection: await recallProjection.previewContextProjection(ctx.userId, { taskRunId, ...(projectId !== undefined ? { projectId } : {}), ...(workspaceId !== undefined ? { workspaceId } : {}), purpose, ...(taskText !== undefined ? { taskText } : {}), ...(authorization !== undefined ? { authorization } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) }) }; },
  'recall.projections.list': async ({ taskRunId, conversationId, workspaceId, status, includeExpired, limit } = {}, ctx) => {
    if (taskRunId !== undefined && !safeId(taskRunId)) throw new Error('invalid task run id');
    if (conversationId !== undefined && !safeId(conversationId)) throw new Error('invalid conversation id');
    if (workspaceId !== undefined && !safeId(workspaceId)) throw new Error('invalid workspace id');
    if (status !== undefined && !['preview', 'confirmed', 'deferred', 'rejected', 'expired', 'revoked'].includes(status)) throw new Error('invalid projection status');
    if (includeExpired !== undefined && typeof includeExpired !== 'boolean') throw new Error('invalid include expired');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) throw new Error('invalid projection limit');
    return {
      ok: true,
      projections: await recallProjection.listContextProjections(ctx.userId, {
        ...(taskRunId !== undefined ? { taskRunId } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(workspaceId !== undefined ? { workspaceId } : {}),
        ...(status !== undefined ? { status } : {}),
        ...(includeExpired !== undefined ? { includeExpired } : {}),
        ...(limit !== undefined ? { limit } : {}),
      }),
    };
  },
  'recall.projections.confirm': async ({ projectionId, cid } = {}, ctx) => { if (!safeId(projectionId) || !safeId(cid)) throw new Error('invalid projection confirm'); return { ok: true, ...(await kstarProjectionDecision.confirmProjectionAndResumeCommander(ctx.userId, { projectionId, cid })) }; },
  'recall.projections.retryForecast': async ({ projectionId, cid } = {}, ctx) => { if (!safeId(projectionId) || !safeId(cid)) throw new Error('invalid projection retry'); return { ok: true, ...(await kstarProjectionDecision.retryProjectionInCommander(ctx.userId, { projectionId, cid })) }; },
  'recall.projections.revise': async ({ projectionId, purpose, addAssetIds, removeAssetIds, decisionNote } = {}, ctx) => { if (!safeId(projectionId) || (purpose !== undefined && typeof purpose !== 'string') || (addAssetIds !== undefined && (!Array.isArray(addAssetIds) || addAssetIds.length > 100 || addAssetIds.some((id) => !safeId(id)))) || (removeAssetIds !== undefined && (!Array.isArray(removeAssetIds) || removeAssetIds.length > 100 || removeAssetIds.some((id) => !safeId(id)))) || (decisionNote !== undefined && typeof decisionNote !== 'string')) throw new Error('invalid projection revision'); return { ok: true, projection: await recallProjection.reviseContextProjection(ctx.userId, projectionId, { ...(purpose !== undefined ? { purpose } : {}), ...(addAssetIds !== undefined ? { addAssetIds } : {}), ...(removeAssetIds !== undefined ? { removeAssetIds } : {}), ...(decisionNote !== undefined ? { decisionNote } : {}) }) }; },
  'recall.projections.revoke': async ({ projectionId } = {}, ctx) => { if (!safeId(projectionId)) throw new Error('invalid projection id'); return { ok: true, projection: await recallProjection.revokeModelSelectedProjection(ctx.userId, projectionId) }; },
  // 用户 @ 钉住的资产走独立撤销口。与模型自选线
  // 分开是为了两条授权语义各自可审计，且既有"用户确认的语义投影不可一键撤销"
  // 的边界不被放宽。
  'recall.projections.revokePinned': async ({ projectionId } = {}, ctx) => { if (!safeId(projectionId)) throw new Error('invalid projection id'); return { ok: true, projection: await recallProjection.revokeUserPinnedProjection(ctx.userId, projectionId) }; },
  // 用户 @ 钉住的资产：composer 引用条据此显示「名称 · vN」
  // 并支持撤销。只返回 projectionId/assetId/title/version，不含正文。
  'recall.projections.pinnedAssets': async ({ cid } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid conversation id');
    return { ok: true, items: await recallProjection.listUserPinnedAssets(ctx.userId, cid) };
  },
  // 用户引用被拦的留痕：发送前重检不再静默——回执卡
  // 据此说明"最近一轮为什么没带上、是哪条规则"。只返回标题 + 规则标识，不含正文。
  'recall.injections.omissions': async ({ cid, limit } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid conversation id');
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 20)) {
      throw new Error('invalid omission limit');
    }
    return {
      ok: true,
      omissions: await recallProjection.listConversationOmissions(ctx.userId, cid, limit === undefined ? 20 : limit),
    };
  },
  'recall.projections.availableAssets': async ({ projectionId } = {}, ctx) => { if (!safeId(projectionId)) throw new Error('invalid projection id'); return { ok: true, assets: await recallProjection.listAvailableProjectionAssets(ctx.userId, projectionId) }; },
  'recall.projections.confirmAndApproveWake': async ({ cid, projectionId, wakeRequestId } = {}, ctx) => { if (!safeId(cid) || !safeId(projectionId) || !safeId(wakeRequestId)) throw new Error('invalid projection wake confirmation'); return recallProjection.confirmAndApproveWake(ctx.userId, { cid, projectionId, wakeRequestId }); },
  'recall.projections.defer': async ({ projectionId, note } = {}, ctx) => { if (!safeId(projectionId) || (note !== undefined && (typeof note !== 'string' || note.length > 1_000))) throw new Error('invalid projection id'); return { ok: true, projection: await recallProjection.deferContextProjection(ctx.userId, projectionId, note) }; },
  'recall.projections.reject': async ({ projectionId, cid, note } = {}, ctx) => { if (!safeId(projectionId) || !safeId(cid) || (note !== undefined && (typeof note !== 'string' || note.length > 1_000))) throw new Error('invalid projection id'); return { ok: true, ...(await kstarProjectionDecision.rejectProjectionAndResumeCommander(ctx.userId, { projectionId, cid, note })) }; },
  'kstar.failures.list': async ({ conversationId } = {}, ctx) => {
    if (conversationId !== undefined && !safeId(conversationId)) return { ok: false, error: 'invalid kstar failure conversation id' };
    try {
      return { ok: true, failures: await kstarFailures.listKstarFailures(ctx.userId, conversationId !== undefined ? { conversationId } : {}) };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'kstar.improvement.outcomes.list': async ({ limit, conclusion } = {}, ctx) => {
    if (limit !== undefined) {
      const n = Number(limit);
      if (!Number.isInteger(n) || n < 1 || n > 100) return { ok: false, error: 'invalid kstar improvement outcome limit' };
    }
    const conclusionValue = conclusion === undefined ? undefined : String(conclusion) as KstarImprovementConclusion;
    if (conclusionValue !== undefined && !KSTAR_IMPROVEMENT_CONCLUSIONS.includes(conclusionValue)) {
      return { ok: false, error: 'invalid kstar improvement outcome conclusion' };
    }
    try {
      const outcomes = await listKstarImprovementOutcomes(ctx.userId, {
        limit: limit === undefined ? 50 : Number(limit),
        conclusion: conclusionValue,
      });
      return { ok: true, outcomes };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'kstar.episodes.list': async ({ limit } = {}, ctx) => {
    try {
      const episodes = await listKstarEpisodes(ctx.userId);
      const n = Number(limit);
      const capped = Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 100;
      const sliced = episodes.slice(0, capped);
      const { readKstarReview } = await import('../features/kstar/review-service');
      const { canConfirmKstarReview } = await import('../features/kstar/task-closure');
      const reviews = await Promise.all(
        sliced.map((episode) => readKstarReview(ctx.userId, episode.id).catch(() => null)),
      );
      return {
        ok: true,
        total: episodes.length,
        episodes: sliced.map((episode, index) => {
          const review = reviews[index];
          return {
            id: episode.id,
            createdAt: episode.createdAt,
            status: (episode.r && episode.r.status) || 'unknown',
            goal: String((episode.t && episode.t.userGoal) || '').slice(0, 200),
            summary: String((episode.s && episode.s.conversationSummary) || '').slice(0, 200),
            durationMs: episode.r && typeof episode.r.durationMs === 'number' ? episode.r.durationMs : null,
            ...(review ? {
              reviewState: review.reviewState,
              canConfirm: canConfirmKstarReview(review),
              ...(review.outcome ? { reviewOutcome: review.outcome } : {}),
              ...(review.expectedResult ? { expectedResult: String(review.expectedResult).slice(0, 300) } : {}),
              ...(review.actualResult ? { actualResult: String(review.actualResult).slice(0, 300) } : {}),
            } : {}),
          };
        }),
      };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  },
  'recall.projections.card': async ({ projectionId } = {}, ctx) => { if (!safeId(projectionId)) throw new Error('invalid projection id'); return { ok: true, card: await recallProjectionCard.buildProjectionCard(ctx.userId, projectionId) }; },
  'recall.projections.postCard': async ({ cid, projectionId } = {}, ctx) => { if (!safeId(cid) || !safeId(projectionId)) throw new Error('invalid projection message'); return { ok: true, ...(await recallProjectionMessage.postProjectionCardMessage(ctx.userId, { cid, projectionId }, { send: async (payload) => ({ id: (await groupChat.sendCommanderMessage({ userId: ctx.userId, cid, text: String(payload.text || ''), ...(payload.card ? { recall_projection_card: { projectionId: payload.card.projectionId, authorization: payload.card.authorization, presentation: 'sidecar' } } : {}) })).msg?.id || '' }) })) }; },
  'recall.projections.previewAndPostCard': async ({ cid, taskRunId, workspaceId, purpose, taskText, authorization, expiresAt } = {}, ctx) => { if (!safeId(cid) || !safeId(taskRunId) || (workspaceId !== undefined && !safeId(workspaceId)) || typeof purpose !== 'string' || (taskText !== undefined && (typeof taskText !== 'string' || taskText.length > 2_000)) || (authorization !== undefined && authorization !== 'user_confirmed' && authorization !== 'workspace_policy' && authorization !== 'not_required') || (expiresAt !== undefined && typeof expiresAt !== 'string')) throw new Error('invalid projection message'); return { ok: true, ...(await recallProjectionMessage.previewAndPostProjectionCard(ctx.userId, { cid, taskRunId, ...(workspaceId !== undefined ? { workspaceId } : {}), purpose, ...(taskText !== undefined ? { taskText } : {}), ...(authorization !== undefined ? { authorization } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) }, { send: async (payload) => ({ id: (await groupChat.sendCommanderMessage({ userId: ctx.userId, cid, text: String(payload.text || ''), recall_projection_card: { projectionId: payload.card.projectionId, authorization: payload.card.authorization, presentation: 'sidecar' } })).msg?.id || '' }) })) }; },
  'recall.projections.previewAndPostForNextTask': async ({ cid, workspaceId, purpose, taskText, authorization, expiresAt } = {}, ctx) => { if (!safeId(cid) || (workspaceId !== undefined && !safeId(workspaceId)) || (purpose !== undefined && typeof purpose !== 'string') || (taskText !== undefined && (typeof taskText !== 'string' || taskText.length > 2_000)) || (authorization !== undefined && authorization !== 'user_confirmed' && authorization !== 'workspace_policy' && authorization !== 'not_required') || (expiresAt !== undefined && typeof expiresAt !== 'string')) throw new Error('invalid projection message'); return { ok: true, ...(await recallProjectionMessage.previewAndPostProjectionCardForNextTask(ctx.userId, { cid, ...(workspaceId !== undefined ? { workspaceId } : {}), ...(purpose !== undefined ? { purpose } : {}), ...(taskText !== undefined ? { taskText } : {}), ...(authorization !== undefined ? { authorization } : {}), ...(expiresAt !== undefined ? { expiresAt } : {}) }, { send: async (payload) => ({ id: (await groupChat.sendCommanderMessage({ userId: ctx.userId, cid, text: String(payload.text || ''), recall_projection_card: { projectionId: payload.card.projectionId, authorization: payload.card.authorization, presentation: 'sidecar' } })).msg?.id || '' }) })), }; },
  'recall.projections.reviseAndPostCard': async ({ cid, projectionId, purpose, addAssetIds, removeAssetIds, decisionNote } = {}, ctx) => { if (!safeId(cid) || !safeId(projectionId) || (purpose !== undefined && typeof purpose !== 'string') || (addAssetIds !== undefined && (!Array.isArray(addAssetIds) || addAssetIds.length > 100 || addAssetIds.some((id) => !safeId(id)))) || (removeAssetIds !== undefined && (!Array.isArray(removeAssetIds) || removeAssetIds.length > 100 || removeAssetIds.some((id) => !safeId(id)))) || (decisionNote !== undefined && typeof decisionNote !== 'string')) throw new Error('invalid projection message'); return { ok: true, ...(await recallProjectionMessage.reviseAndPostProjectionCard(ctx.userId, { cid, projectionId, ...(purpose !== undefined ? { purpose } : {}), ...(addAssetIds !== undefined ? { addAssetIds } : {}), ...(removeAssetIds !== undefined ? { removeAssetIds } : {}), ...(decisionNote !== undefined ? { decisionNote } : {}) }, { send: async (payload) => ({ id: (await groupChat.sendCommanderMessage({ userId: ctx.userId, cid, text: String(payload.text || ''), recall_projection_card: { projectionId: payload.card.projectionId, authorization: payload.card.authorization, presentation: 'sidecar' } })).msg?.id || '' }) })) }; },
  // 会话输入框的 @资产 共用此挂载接口；认知资产页已移除挂载入口。
  // 保留已确认版本快照与会话卡，供下一轮注入及用户撤销。
  'recall.projections.attachToConversation': async ({ assetId, conversationId, agentId } = {}, ctx) => {
    if ((!safeId(assetId) && !isOntologyMdRefId(assetId)) || !safeId(conversationId)) throw new Error('invalid recall projection attach');
    if (agentId !== undefined && !safeId(agentId)) throw new Error('invalid recall projection attach agent');
    const projection = await recallProjection.previewContextProjection(ctx.userId, {
      taskRunId: safeId(assetId) && assetId.length + conversationId.length + 13 <= 160
        ? `user-attach-${assetId}-${conversationId}`
        : 'user-attach-' + createHash('sha256').update(JSON.stringify([assetId, conversationId])).digest('hex'),
      purpose: 'user_pinned',
      authorization: 'user_confirmed',
      conversationId,
      confirm: true,
      explicitAssetIds: [assetId],
      ...(agentId ? { agentId } : {}),
    });
    return {
      ok: true,
      // assetVersions = 本次挂载冻结的在用版（引用 chip 与回执
      // 要显示"名称 · vN"，且界面所见即注入所用）。
      projection: {
        id: projection.id,
        assetIds: projection.assetIds,
        status: projection.status,
        ...(projection.assetVersions ? { assetVersions: projection.assetVersions } : {}),
      },
      ...(await recallProjectionMessage.postProjectionCardMessage(ctx.userId, { cid: conversationId, projectionId: projection.id }, { send: async (payload) => ({ id: (await groupChat.sendCommanderMessage({ userId: ctx.userId, cid: conversationId, text: String(payload.text || ''), recall_projection_card: { projectionId: payload.card.projectionId, authorization: payload.card.authorization, presentation: 'sidecar' } })).msg?.id || '' }) })),
    };
  },
  'recall.projections.read': async ({ projectionId } = {}, ctx) => { if (!safeId(projectionId)) throw new Error('invalid projection id'); return { ok: true, projection: await recallProjection.readContextProjection(ctx.userId, projectionId) }; },

  'recall.cognitionChain.read': async ({ assetId } = {}, ctx) => {
    if (!safeId(assetId)) throw new Error('invalid recall asset id');
    const { traceCognitionChainByAsset } = await import('../features/recall/cognition-chain');
    return { ok: true, chain: await traceCognitionChainByAsset(ctx.userId, assetId) };
  },
  'recall.usage.list': async ({ assetId } = {}, ctx) => { if (assetId !== undefined && !safeId(assetId) && !isMdEntityReadRefId(assetId)) throw new Error('invalid recall asset id'); return { ok: true, usage: await recallUsage.listRecallUsage(ctx.userId, assetId) }; },

  // 接续快照把任务状态带到新会话，但不作为资产或认知树叶片。
  //
  // `total` 与 `items.length` 分开返回：limit 截断的是显示条数，不是事实条数。
  'recall.continuation.list': async ({ limit } = {}, ctx) => {
    if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 200)) {
      throw new Error('invalid continuation limit');
    }
    const { listContinuationSnapshots } = await import('../features/task_continuation');
    return { ok: true, ...(await listContinuationSnapshots(ctx.userId, { ...(limit !== undefined ? { limit } : {}) })) };
  },
  'recall.continuation.read': async ({ conversationId, projectId } = {}, ctx) => {
    if (!safeId(conversationId)) throw new Error('invalid conversation id');
    if (projectId !== undefined && projectId !== null && !safeId(projectId)) throw new Error('invalid project id');
    const { readContinuationSnapshot } = await import('../features/task_continuation');
    return {
      ok: true,
      snapshot: await readContinuationSnapshot(ctx.userId, conversationId, projectId ?? null),
    };
  },

  // 使用反馈写入统一使用记录；治理事件不再聚合成旧资产事实链。
  'recall.usage.feedback': async ({ cid, messageId, feedback, assetId } = {}, ctx) => {
    if (!safeId(cid) || !safeId(messageId) || (feedback !== 'positive' && feedback !== 'negative')) {
      throw new Error('invalid Recall usage feedback');
    }
    if (assetId !== undefined && !safeId(assetId)) throw new Error('invalid Recall usage feedback asset');
    return {
      ok: true,
      result: await recallUsageFeedback.recordRecallMessageFeedback(ctx.userId, {
        cid, messageId, feedback, ...(assetId ? { assetId } : {}),
      }),
    };
  },

  // Cognition asset APIs below expose the canonical formal-asset types.
  'cognition.assets.list': async ({ type, limit, spaceId } = {}, ctx) => {
    const allowed = new Set(['cognition', 'personal', 'rule', 'template', 'skill_method', 'fact']);
    if (type !== undefined && !allowed.has(String(type))) throw new Error('invalid cognition asset type');
    if (spaceId !== undefined && !safeId(spaceId)) throw new Error('invalid spaceId');
    const { listKnowledgeRecords } = await import('../features/cognition/knowledge-service');
    const all = (await listKnowledgeRecords(ctx.userId, { includeOwnerOnly: true, workspaceId: spaceId }))
      .filter(row => type === undefined || row.type === type);
    const n = limit === undefined ? undefined : Number(limit);
    const bounded = Number.isFinite(n) && (n as number) > 0 ? Math.min(n as number, 500) : undefined;
    return { ok: true, assets: bounded ? all.slice(0, bounded) : all, total: all.length };
  },

  'cognition.assets.read': async ({ assetId } = {}, ctx) => {
    if (!safeId(assetId) && !isOntologyMdRefId(assetId)) throw new Error('invalid cognition asset id');
    const { readKnowledgeRecord } = await import('../features/cognition/knowledge-service');
    return { ok: true, asset: await readKnowledgeRecord(ctx.userId, assetId) };
  },

  'cognition.assets.versions.list': async ({ assetId } = {}, ctx) => {
    if (!safeId(assetId) && !isOntologyMdRefId(assetId)) throw new Error('invalid cognition asset id');
    const [{ listKnowledgeVersions }, { listAssetUsageReceipts }] = await Promise.all([
      import('../features/cognition/knowledge-service'),
      import('../features/recall/asset-usage-receipt'),
    ]);
    const versions = await listKnowledgeVersions(ctx.userId, assetId);
    const counts = new Map<string, { version: string; applied: number; contradicted: number; total: number }>();
    for (const receipt of await listAssetUsageReceipts(ctx.userId)) {
      if (String(receipt.assetId || '') !== assetId) continue;
      const version = String(receipt.assetVersion || '');
      if (!version) continue;
      const entry = counts.get(version) || { version, applied: 0, contradicted: 0, total: 0 };
      entry.total += 1;
      if (receipt.status === 'applied') entry.applied += 1;
      if (receipt.status === 'contradicted') entry.contradicted += 1;
      counts.set(version, entry);
    }
    return {
      ok: true,
      versions: versions.map(row => ({
        schemaVersion: 1, ownerId: ctx.userId, id: `${assetId}-v${row.version}`, assetId,
        version: row.version, at: row.at, snapshot: row.snapshot,
        ...(row.revisionId ? { revisionId: row.revisionId } : {}),
      })),
      usage: [...counts.values()],
      audit: [],
    };
  },

  'cognition.assets.usage.list': async ({ assetId, limit } = {}, ctx) => {
    if (!safeId(assetId) && !isOntologyMdRefId(assetId)) throw new Error('invalid cognition asset id');
    const { listAssetUsageReceiptViews } = await import('../features/recall/asset-usage-receipt');
    const bounded = Number(limit);
    return { ok: true, items: await listAssetUsageReceiptViews(ctx.userId, assetId,
      Number.isFinite(bounded) && bounded > 0 ? Math.min(bounded, 200) : 50) };
  },

  'cognition.twoHomes.read': async ({ home, query, limit } = {}, ctx) => {
    if (home !== undefined && home !== 'ontology' && home !== 'skill') throw new Error('invalid knowledge home');
    const { readTwoHomes } = await import('../features/cognition/two-homes');
    const bounded = Number(limit);
    return { ok: true, result: await readTwoHomes(ctx.userId, {
      ...(home ? { home } : {}),
      ...(typeof query === 'string' && query.trim() ? { query: query.trim().slice(0, 200) } : {}),
      ...(Number.isFinite(bounded) && bounded > 0 ? { limit: Math.min(bounded, 500) } : {}),
    }) };
  },

  'cognition.skills.mark': async ({ skillId, source } = {}, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const allowed = source === 'formed' || source === 'migrated' || source === 'manual';
    const { markSkillCognitionForUser } = await import('../features/cognition/skill-home');
    const ok = await markSkillCognitionForUser(ctx.userId, skillId, allowed ? source : 'manual');
    return { ok };
  },


  /** 认知技能的使用效果：只读最近 7 天的调用与出错计数。 */
  'cognition.skillUsage': async (_args, ctx) => {
    const { aggregateSkillMetrics } = await import('../features/skill_metrics');
    return { ok: true, report: await aggregateSkillMetrics({ sinceDays: 7 }) };
  },

  // 两家一致性巡检的只读结果：open 是待处理，resolved 保留历史。
  'cognition.twoHomes.inspection': async (_args, ctx) => {
    const { readTwoHomesInspectionReport } = await import('../features/cognition/two-homes-inspection');
    const report = readTwoHomesInspectionReport(ctx.userId);
    return { ok: true, report: report ?? null,
      open: report?.issues.filter(row => row.status === 'open') ?? [],
      resolved: report?.issues.filter(row => row.status === 'resolved') ?? [] };
  },

  // 「待我处理」的唯一读口。判断规则在 cognition/inbox-adapter.ts，与晋升 gate、
  // Runtime gate 复用同一批函数——渲染层不再自己判断什么算待办。
  'cognition.inbox.list': async (_args, ctx) => {
    // 待办读口本身不截断，所以 total 恒等于 items.length；仍显式返回，
    // 让「items + total」在认知资产各读口上是同一个契约，渲染层不必按页
    // 记住哪个口有 total、哪个没有。
    const items = await cognition.listCognitionInbox(ctx.userId);
    const { listOpenCognitionScanProposals } = await import('../features/cognition/scan/proposals');
    const { projectCognitionScanProposal } = await import('../features/cognition/scan/proposal-view');
    const { describeScanProposal } = await import('../features/cognition/scan/inbox-view');
    const short = (value: unknown, limit: number): string => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, limit);
    const scanDetail = (proposal: Awaited<ReturnType<typeof listOpenCognitionScanProposals>>[number]): string => {
      const target = proposal.target?.title || proposal.target?.id || '新内容';
      if (proposal.action === 'merge') {
        const patchNote = proposal.skillPatch
          ? `（正文补丁：「${short(proposal.skillPatch.find, 40)}」→「${short(proposal.skillPatch.replace, 60)}」）`
          : '';
        return `合并：${target} → ${proposal.mergeInto?.title || proposal.mergeInto?.id || '未指定目标'}${patchNote}`;
      }
      if (proposal.action === 'archive_delete') {
        return proposal.target?.kind === 'skill' ? `移出认知：${target}（技能包保留）` : `归档：${target}`;
      }
      if (proposal.action === 'modify') {
        if (proposal.skillPatch) {
          return `修改 SKILL.md：「${short(proposal.skillPatch.find, 60)}」→「${short(proposal.skillPatch.replace, 80)}」`;
        }
        const fields = proposal.patch ? Object.keys(proposal.patch).join('、') : '内容';
        return `修改：${target}（字段：${fields}）`;
      }
      const record = proposal.createRecord || {};
      const label = record.kind === 'entity' ? '实体' : record.kind === 'assertion' ? '断言'
        : record.kind === 'skill' ? '技能' : '规则';
      return `新增${label}：${short(record.name || record.requirement || record.description || record.value, 80)}`;
    };
    const scanTitle = (
      proposal: Awaited<ReturnType<typeof listOpenCognitionScanProposals>>[number],
      mdView?: ReturnType<typeof describeScanProposal>,
    ): string => {
      const actionMap: Record<string, string> = {
        create: '新增',
        modify: '更新',
        merge: '合并',
        archive_delete: '归档',
      };
      const kindMap: Record<string, string> = {
        rule: '规则',
        entity: '实体',
        definition: '概念',
        skill: '技能',
      };
      const actionLabel = actionMap[proposal.action] || '调整';
      const rawKind = mdView?.targetRecordKind || (proposal.target?.kind === 'skill' ? 'skill' : String(proposal.createRecord?.kind || ''));
      const kindLabel = kindMap[rawKind] || '';
      const rawName = mdView?.targetTitle
        || proposal.target?.title
        || (typeof proposal.createRecord?.name === 'string' ? proposal.createRecord.name : '')
        || short(proposal.summary, 28);
      const cleanName = short(rawName, 48);
      return cleanName ? `${actionLabel}${kindLabel}：${cleanName}` : short(proposal.summary, 60);
    };
    const scanItems = (await listOpenCognitionScanProposals(ctx.userId)).map((proposal) => {
      const mdView = proposal.ontologyMdPatch ? describeScanProposal(ctx.userId, proposal) : undefined;
      const title = scanTitle(proposal, mdView);
      const rawDetail = proposal.ontologyMdPatch ? proposal.summary : scanDetail(proposal);
      const detail = rawDetail === title ? '' : rawDetail;
      return {
        id: `scan:${proposal.id}`,
        kind: 'scan_adjustment' as const,
        urgency: 'confirm' as const,
        title,
        ...(proposal.target ? { assetId: proposal.target.id } : {}),
        assetIds: [...new Set([
          ...(proposal.target ? [proposal.target.id] : []),
          ...(proposal.mergeInto ? [proposal.mergeInto.id] : []),
        ])],
        ...(detail ? { detail } : {}),
        actions: ['approve', 'reject'] as const,
        scan: projectCognitionScanProposal(proposal, mdView),
        at: proposal.createdAt,
      };
    });
    const all = [...items, ...scanItems];
    // 治理分组：加法返回。旧渲染层/读失败侧拿不到 groups
    // 时按 items 平铺——降级路径在渲染层有测试钉着。
    return { ok: true, items: all, total: all.length, groups: cognition.groupCognitionInbox(all) };
  },

  // 待办处置通道：入参 id 就是
  // `cognition.inbox.list` 返回的 items[].id。分发与"哪些类没有一键动作"的判断在
  // features/cognition/inbox-adapter，这里只校验形状。没有动作可做的类别回
  // ok:false + code，**不计为成功**。
  'cognition.inbox.resolve': async ({ id, action, note, applicableWhen, forbiddenWhen, targetAssetId } = {}, ctx) => {
    if (typeof id !== 'string' || !id) throw new Error('invalid cognition inbox item id');
    if (typeof action !== 'string' || !action) throw new Error('invalid cognition inbox action');
    if (note !== undefined && (typeof note !== 'string' || note.length > 1_000)) throw new Error('invalid cognition inbox note');
    // 新增参数全部可选：不传时既有行为逐字不变。
    const asConditionList = (value: unknown, label: string): string[] | undefined => {
      if (value === undefined) return undefined;
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) throw new Error(`invalid ${label}`);
      if (value.length > 32) throw new Error(`invalid ${label}`);
      return value as string[];
    };
    const applicable = asConditionList(applicableWhen, 'applicableWhen');
    const forbidden = asConditionList(forbiddenWhen, 'forbiddenWhen');
    if (targetAssetId !== undefined && (typeof targetAssetId !== 'string' || !safeId(targetAssetId))) throw new Error('invalid target asset id');
    return cognition.resolveCognitionInboxItem(ctx.userId, {
      id, action,
      ...(note !== undefined ? { note } : {}),
      ...(applicable !== undefined ? { applicableWhen: applicable } : {}),
      ...(forbidden !== undefined ? { forbiddenWhen: forbidden } : {}),
      ...(targetAssetId !== undefined ? { targetAssetId } : {}),
    });
  },

  'skills.versions.summary': async ({ skillId } = {}, ctx) => {
    if (!safeId(skillId)) throw new Error('invalid skill id');
    return { ok: true, summary: await cognition.getSkillCognitionSummary(ctx.userId, skillId) };
  },

  'skills.versions.diff': async ({ skillId, fromVersion, toVersion } = {}, ctx) => {
    if (!safeId(skillId) || typeof fromVersion !== 'string' || !fromVersion.trim()
      || typeof toVersion !== 'string' || !toVersion.trim()) throw new Error('invalid skill diff request');
    return { ok: true, diff: await cognition.diffSkillCognitionVersions(ctx.userId, skillId, fromVersion.trim(), toVersion.trim()) };
  },

  'skills.versions.rollback.preview': async ({ skillId, version } = {}, ctx) => {
    if (!safeId(skillId) || typeof version !== 'string' || !version.trim() || !safeId(version.trim())) throw new Error('invalid skill rollback preview');
    return { ok: true, preview: await cognition.previewSkillCognitionRollback(ctx.userId, skillId, version.trim()) };
  },

  'skills.versions.rollback': async ({ skillId, version, expectedManifestHash, expectedRevisionId, allowPartialLegacy } = {}, ctx) => {
    if (!safeId(skillId)) throw new Error('invalid skill id');
    if (typeof version !== 'string' || !version.trim() || !safeId(version.trim())) throw new Error('invalid skill version');
    if (expectedManifestHash !== undefined && (typeof expectedManifestHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedManifestHash))) throw new Error('invalid skill manifest hash');
    if (expectedRevisionId !== undefined && (typeof expectedRevisionId !== 'string' || !safeId(expectedRevisionId))) throw new Error('invalid skill revision');
    if (allowPartialLegacy !== undefined && typeof allowPartialLegacy !== 'boolean') throw new Error('invalid legacy rollback confirmation');
    return { ok: true, result: await cognition.rollbackSkillCognitionVersion(ctx.userId, skillId, version.trim(), {
      ...(expectedManifestHash ? { manifestHash: expectedManifestHash } : {}),
      ...(expectedRevisionId ? { revisionId: expectedRevisionId } : {}),
      ...(allowPartialLegacy === true ? { allowPartialLegacy: true } : {}),
    }) };
  },

  [groupChatAbortContract.channel]: async (payload, ctx) => {
    const request = groupChatAbortContract.request.safeParse(payload);
    const { cid, run_id, agent_ids, reason } = (request.success ? request.data : payload) as Record<string, unknown>;
    if (typeof cid !== 'string' || !safeId(cid)) throw new Error('invalid cid');
    let result: { ok: boolean };
    if (run_id === undefined) result = await groupChat.abort(ctx.userId, cid);
    else {
      if (typeof run_id !== 'string' || !safeId(run_id)) throw new Error('invalid run id');
      const ids = Array.isArray(agent_ids) ? agent_ids : [];
      if (ids.some((id: unknown) => typeof id !== 'string' || !safeId(id))) {
        throw new Error('invalid run abort actors');
      }
      if (reason !== undefined && reason !== 'member_removed' && reason !== 'user_stopped') {
        throw new Error('invalid run abort reason');
      }
      result = await groupChat.abort(ctx.userId, cid, {
        runId: run_id,
        ...(ids.length ? { agentIds: ids } : {}),
        ...(reason ? { reason: reason as 'member_removed' | 'user_stopped' } : {}),
      });
    }
    return groupChatAbortContract.result.parse(result);
  },

  'groupChat.retryRun': async ({ cid, run_id, agent_ids, request_id }, ctx) => {
    if (!safeId(cid) || !safeId(run_id) || !safeId(request_id)) {
      throw new Error('invalid run retry request');
    }
    if (!Array.isArray(agent_ids)
      || !agent_ids.length
      || agent_ids.some((id: unknown) => typeof id !== 'string' || !safeId(id))) {
      throw new Error('invalid run retry actors');
    }
    return groupChat.retryRun({
      userId: ctx.userId,
      cid,
      runId: run_id,
      agentIds: agent_ids,
      requestId: request_id,
    });
  },

  'groupChat.deleteMessages': async ({ cid, message_ids }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const ids = Array.isArray(message_ids) ? message_ids.filter((id: unknown) => typeof id === 'string') : [];
    return groupChat.deleteMessages(ctx.userId, cid, ids);
  },

  'groupChat.listMembers': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversation(ctx.userId, cid, projectIdHint);
    if (!conv) {
      return { ok: false, error: 'conversation not found', actors: [] };
    }
    return groupChat.listMembers(ctx.userId, cid, conv.project_id ?? null);
  },

  // ── A2A 通讯录（MVP）────────────────────────────────────────────
  // 关系权威在 Hub（D-1），本机 store 只做缓存/申请/往来记录；接口形状与 Hub
  // 一致，接 Hub 时只替换 store 内部实现（D-11 先用本地栈）。
  // 注意：IPC 结果按 preload 约定加 `ok`，数组必须包在字段里返回，否则会被展开。
  'contacts.list': async (_args, ctx) => (
    { contacts: await contacts.listContacts(ctx.userId) }
  ),
  'contacts.lookupByPhone': async ({ phone }, ctx) => (
    { lookup: await contacts.lookupPhone(ctx.userId, String(phone || '')) }
  ),
  'contacts.requests': async (_args, ctx) => (
    { requests: await contacts.listRequests(ctx.userId) }
  ),
  'contacts.requestAdd': async ({ phone, note, peerUserId, peerName }, ctx) => (
    {
      request: await contacts.requestAdd(ctx.userId, {
        phone: String(phone || ''),
        ...(note ? { note: String(note).slice(0, 200) } : {}),
        // 本地栈阶段（D-11）没有 Hub 目录可用，允许直接指定对方账号，便于同机双实例
        // 演示；接入 Hub 后由手机号查找解析，这两个入参会被忽略。
        ...(peerUserId ? { peerUserId: String(peerUserId) } : {}),
        ...(peerName ? { peerName: String(peerName) } : {}),
      }),
    }
  ),
  'contacts.acceptRequest': async ({ id }, ctx) => (
    { request: await contacts.acceptRequest(ctx.userId, String(id || '')) }
  ),
  'contacts.rejectRequest': async ({ id }, ctx) => (
    { request: await contacts.rejectRequest(ctx.userId, String(id || '')) }
  ),
  // 删除联系人（AC-10）：关系结束，双方在本机的 A2A 会话也一起收尾。
  'contacts.remove': async ({ userId }, ctx) => {
    return contacts.deleteContact(ctx.userId, String(userId || ''));
  },
  'contacts.setDefaultScope': async ({ userId, agentId, workspace }, ctx) => (
    {
      contact: await contacts.setDefaultScope(ctx.userId, String(userId || ''), {
        // 传空串表示「按接待时选择」：必须原样透传，否则清不掉默认值。
        ...(agentId !== undefined ? { agentId: String(agentId) } : {}),
        ...(workspace !== undefined ? { workspace: String(workspace) } : {}),
      }),
    }
  ),
  'contacts.history': async ({ userId }, ctx) => (
    { history: await contacts.listHistory(ctx.userId, userId ? String(userId) : undefined) }
  ),

  // ── A2A 请示（D-7）─────────────────────────────────────────────
  // Private question/proposal stay local; only owner-selected final wording crosses relay.
  'a2a.consultations.list': async ({ conversationId, state } = {}, ctx) => ({
    consultations: await a2aConsultations.listConsultations(ctx.userId, {
      ...(conversationId ? { conversationId: String(conversationId) } : {}),
      ...(state ? { state: String(state) as never } : {}),
    }),
  }),
  'a2a.consultations.create': async ({ conversationId, question, proposedReply }, ctx) => ({
    consultation: await requestConsultationForConversation(ctx.userId, {
      conversationId: String(conversationId || ''),
      question: String(question || ''),
      proposedReply: String(proposedReply || ''),
    }),
  }),
  // 接收方确认接待（D-04）：waiting → active，然后按这次确认的范围开跑。
  'a2a.reception.preview': async ({ conversationId, workspace, spaceId } = {}, ctx) => {
    if (typeof conversationId !== 'string' || !safeId(conversationId)) return { error: 'conversation id is required' };
    return previewReceptionWorkspace(ctx.userId, { conversationId, workspace, spaceId });
  },
  'a2a.reception.confirm': async ({ conversationId, workspace, spaceId, assistantAgentId, expectedPreview, expectedMessageId }, ctx) => {
    if (typeof conversationId !== 'string' || !safeId(conversationId)) return { confirmed: false, error: 'conversation id is required' };
    // 绑定的是渲染层显示的那条 pending；不带=旧调用方兼容，带了就必须是合法字符串。
    if (_invalidExpectedMessageId(expectedMessageId)) return { confirmed: false, error: 'invalid expected message id' };
    const confirmed = await confirmReception(ctx.userId, {
      conversationId,
      expectedPreview,
      workspace,
      ...(spaceId !== undefined ? { spaceId } : {}),
      ...(assistantAgentId !== undefined ? { assistantAgentId } : {}),
      ...(expectedMessageId !== undefined ? { expectedMessageId } : {}),
    });
    if ('error' in confirmed) return { confirmed: false, ...confirmed };
    cancelReceptionNudge(ctx.userId, String(conversationId || ''));
    _startA2AReceptionAnswer(ctx.userId, confirmed.question);
    return { confirmed: true, started: true, marker: confirmed.marker };
  },
  // 重启后仍在等本人确认的来访：收件箱本身是渲染层内存，重启即失，主进程这边
  // 按 marker + 会话记录重建，界面才有「确认接待」可点。
  // 读投影前先在写路径收敛过期暂存，避免把已过 TTL 的原文继续留在会话里。
  'a2a.reception.pending': async (_payload, ctx) => {
    await expireStaleReceptions(ctx.userId).catch((error) => {
      // 清理失败不阻断投影：listPendingReceptions 自身按截止时间过滤。
      log.warn('a2a pending reception cleanup failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return { pending: await listPendingReceptions(ctx.userId) };
  },
  // 接收方拒绝这次来访（不回答，也不替本人编话）。
  'a2a.reception.decline': async ({ conversationId, expectedMessageId }, ctx) => {
    if (_invalidExpectedMessageId(expectedMessageId)) return { declined: false, error: 'invalid expected message id' };
    const declined = await declineReception(ctx.userId, String(conversationId || ''), {
      ...(expectedMessageId !== undefined ? { expectedMessageId } : {}),
    });
    if ('error' in declined) return { declined: false, error: declined.error };
    cancelReceptionNudge(ctx.userId, String(conversationId || ''));
    return { declined: true, marker: declined.marker };
  },
  'a2a.conversations.listForContact': async ({ contactUserId }, ctx) => ({
    conversations: await listA2AConversationsForContact(ctx.userId, String(contactUserId || '')),
  }),
  'a2a.conversation.prepare': async ({ contactUserId }, ctx) => (
    outbound.prepareA2AQuestion(ctx.userId, String(contactUserId || ''))
  ),
  // A2A 发送侧（AC-04）：输入框点名联系人 → 建/复用发起方会话并走 relay。
  'a2a.question.send': async ({ contactUserId, text, mode, requestId, conversationId }, ctx) => {
    if (mode !== undefined && mode !== 'new' && mode !== 'continue') {
      throw new Error('invalid a2a question mode');
    }
    return outbound.sendA2AQuestion(ctx.userId, {
      contactUserId: String(contactUserId || ''),
      text: String(text || ''),
      ...(mode ? { mode } : {}),
      ...(requestId ? { requestId: String(requestId) } : {}),
      ...(conversationId ? { conversationId: String(conversationId) } : {}),
    });
  },
  // 注意：没有 `a2a.relay.poll`。relay 投递即删，轮询只能有一个消费者，那就是
  // 主进程的 relay 泵（`a2a/relay-pump.ts`）；渲染层收 `a2a:relay` 推送。
  // 会话的 A2A 标识（前端据此显示「确认中」等状态；关系权威仍在 Hub）。
  'a2a.conversationMarker': async ({ conversationId } = {}, ctx) => {
    const cid = String(conversationId || '');
    if (!cid) return { marker: null };
    const conversation = await chats.getConversation(ctx.userId, cid).catch(() => null);
    return { marker: conversation?.a2a ?? null };
  },
  // 5 分钟提示（D-23）：把仍待决且超过窗口的请示标记一次，供发起方显示「稍后回复」。
  'a2a.consultations.nudge': async (_args, ctx) => {
    await recoverConsultations(ctx.userId);
    return { consultations: await a2aConsultations.listConsultations(ctx.userId) };
  },
  'a2a.consultations.answer': async ({ id, decision, text }, ctx) => ({
    consultation: await answerAndDeliverConsultation(
      ctx.userId,
      String(id || ''),
      String(decision || '') as never,
      text ? String(text) : undefined,
    ),
  }),

  'groupChat.runtimeStatus': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversation(ctx.userId, cid, projectIdHint);
    return groupChat.runtimeStatus(ctx.userId, cid, conv?.project_id ?? projectIdHint);
  },

  'groupChat.listCollaborationConflicts': async (args, ctx) => {
    const { cid } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversation(ctx.userId, cid, projectIdHint);
    if (!conv) throw new Error('conversation not found');
    return groupChat.listCollaborationConflicts(ctx.userId, cid);
  },

  'groupChat.resolveCollaborationConflict': async (args, ctx) => {
    const { cid, conflictId, decision, selected_proposal_ids, text, reason } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    if (!safeId(conflictId)) throw new Error('invalid conflict id');
    if (decision !== 'accept' && decision !== 'reject' && decision !== 'merge') throw new Error('invalid conflict resolution decision');
    if (!Array.isArray(selected_proposal_ids)) throw new Error('invalid selected proposal ids');
    if (typeof text !== 'string' || !text.trim()) throw new Error('invalid conflict resolution text');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversation(ctx.userId, cid, projectIdHint);
    if (!conv) throw new Error('conversation not found');
    return groupChat.resolveCollaborationConflict(ctx.userId, cid, conflictId, {
      decision,
      selected_proposal_ids,
      text: text.trim(),
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}),
    });
  },

  'groupChat.reviewCollaborationGate': async (args, ctx) => {
    const { cid, gateId, decision, reason } = args;
    if (!safeId(cid)) throw new Error('invalid cid');
    if (!safeId(gateId)) throw new Error('invalid gate id');
    if (decision !== 'approve' && decision !== 'reject') throw new Error('invalid gate review decision');
    const projectIdHint = conversationProjectHint(args);
    const conv = await chats.getConversation(ctx.userId, cid, projectIdHint);
    if (!conv) throw new Error('conversation not found');
    return groupChat.reviewCollaborationGate(ctx.userId, cid, gateId, {
      decision,
      reviewed_by: 'user',
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}),
    });
  },

  'groupChat.markFormSubmitted': async ({ cid, msgId, formId, values }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof msgId !== 'string' || !msgId) throw new Error('invalid msgId');
    if (typeof formId !== 'string' || !/^[a-f0-9]{8,64}$/.test(formId)) {
      throw new Error('invalid formId');
    }
    if (!values || typeof values !== 'object' || Array.isArray(values)) {
      throw new Error('invalid values');
    }
    return groupChat.markFormSubmittedAndDispatch({
      userId: ctx.userId, cid, msgId, formId, values: values as Record<string, unknown>,
    });
  },

  'groupChat.resolveMarketplaceInstallRequest': async ({ cid, msgId, requestId, decision }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof msgId !== 'string' || !safeId(msgId)) throw new Error('invalid msgId');
    if (typeof requestId !== 'string' || !safeId(requestId)) throw new Error('invalid requestId');
    if (decision !== 'install' && decision !== 'skip') throw new Error('invalid decision');
    return groupChat.resolveMarketplaceInstallRequest({
      userId: ctx.userId,
      cid,
      msgId,
      requestId,
      decision,
    });
  },

  // Generic native directory picker. Used by the agent-input-form
  // `directory` type so coding agents (claude / codex) collect their
  // project directory through the standard input-form pipeline.
  'common.pickDirectory': async ({ title } = {}) => {
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: typeof title === 'string' && title ? title : t('dialog.choose_directory'),
    };
    const res = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths?.length) return { cancelled: true };
    return { cancelled: false, path: res.filePaths[0] };
  },

  'common.pickFiles': async ({ title, extensions, multiple } = {}) => {
    const rawExts = Array.isArray(extensions) ? extensions : CHAT_PICK_EXTENSIONS;
    const picked = await _pickLocalFiles(
      typeof title === 'string' && title ? title : 'Choose files',
      rawExts,
      multiple !== false,
    );
    const files = picked.map((filePath) => {
      const buf = fs.readFileSync(filePath);
      return {
        name: path.basename(filePath),
        dataBase64: buf.toString('base64'),
        size: buf.length,
      };
    });
    return { files };
  },

  // ── Chat attachments (per-cid file pool for main chat) ──
  [personalBotDraftPickContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotDraftPickContract.request.safeParse(payload);
    const input = (request.success ? request.data : payload) as Record<string, unknown>;
    const draft = readPersonalDraftHandle(input);
    const admission = await chatAttachments.verifyPersonalDraftSelection(ctx.userId, { ...draft, selected: [] });
    let picked: string[];
    if (input.kind === 'file') {
      picked = await _pickLocalFiles('Choose files', CHAT_PICK_EXTENSIONS, true);
    } else if (input.kind === 'directory') {
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const options: Electron.OpenDialogOptions = { title: 'Choose folder', properties: ['openDirectory'] };
      const result = parent ? await dialog.showOpenDialog(parent, options) : await dialog.showOpenDialog(options);
      picked = result.canceled ? [] : result.filePaths;
    } else throw new Error('invalid personal draft picker');
    account();
    admission.assertCurrent();
    const items = [];
    const errors = [];
    for (const file of picked) {
      // A prior selected item legitimately changes the draft's binding index.
      // Account and exact intended scope are re-admitted for each item.
      account();
      const result = await chatAttachments.importPersonalDraftPath(ctx.userId, draft, file);
      if (result.ok) items.push(result.info);
      else errors.push({ name: path.basename(file), error: (result as { error: string }).error });
    }
    account();
    return personalBotDraftPickContract.result.parse({ items, errors });
  },

  [personalBotDraftImportContract.channel]: async (payload, ctx) => {
    const account = captureSessionAccountGuard(ctx.userId);
    const request = personalBotDraftImportContract.request.safeParse(payload);
    const input = (request.success ? request.data : payload) as Record<string, unknown>;
    const draft = readPersonalDraftHandle(input);
    const entries = Array.isArray(input.entries) ? input.entries.slice(0, 50) : [];
    const items = [];
    const errors = [];
    for (const entry of entries) {
      account();
      if (typeof entry?.sourcePath !== 'string') throw new Error('invalid attachment path');
      const name = typeof entry.name === 'string' ? entry.name : undefined;
      const result = await chatAttachments.importPersonalDraftPath(ctx.userId, draft, entry.sourcePath, name);
      if (result.ok) items.push(result.info);
      else errors.push({ name: name || path.basename(entry.sourcePath), error: (result as { error: string }).error });
    }
    account();
    return personalBotDraftImportContract.result.parse({ items, errors });
  },

  'conversations.attachments.list': async ({ cid }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    await chatAttachments.warmConversationSpace(ctx.userId, cid);
    return { items: chatAttachments.listPendingAttachments(ctx.userId, cid) };
  },

  'conversations.attachments.upload': async ({ cid, name, data }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    // `data` arrives as base64 (contextBridge can't ferry Buffers cleanly —
    // same convention as contexts.tmp.upload).
    const buf = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data || []);
    return chatAttachments.uploadAttachment(ctx.userId, cid, name || '', buf);
  },

  'conversations.attachments.pickAndUpload': async ({ cid } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const picked = await _pickLocalFiles('Choose files', CHAT_PICK_EXTENSIONS, true);
    const items = [];
    const failed: Array<{ name: string; error: string }> = [];
    for (const filePath of picked) {
      const name = path.basename(filePath);
      try {
        const buf = fs.readFileSync(filePath);
        const res = await chatAttachments.uploadAttachment(ctx.userId, cid, name, buf);
        if (res.ok) items.push({ displayName: name, info: res.info, reused: !!res.reused });
        else failed.push({ name, error: (res as any).error });
      } catch (err) {
        failed.push({ name, error: (err as Error)?.message || String(err) });
      }
    }
    return { items, failed };
  },

  'conversations.attachments.pickAndUploadDir': async ({ cid } = {}, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const res = parent
      ? await dialog.showOpenDialog(parent, { title: 'Choose folder', properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ title: 'Choose folder', properties: ['openDirectory'] });
    if (res.canceled || !res.filePaths?.length) return { items: [], failed: [], canceled: true };

    const sourcePath = res.filePaths[0];
    const result = await chatAttachments.importFolderAttachment(ctx.userId, cid, sourcePath);
    if (!result.ok) {
      return { items: [], failed: [{ name: path.basename(sourcePath), error: (result as { error: string }).error }] };
    }
    return { items: [{ displayName: result.info.displayName || result.info.name, info: result.info }], failed: [] };
  },

  // Drop/paste variant for entries that may be directories. Preload resolved
  // each entry to its OS path; a directory is snapshotted into the
  // conversation's attachment pool (read-only, hierarchy preserved) so the
  // model can list/search/read individual files on demand, while a regular
  // file is imported in place like any other attachment.
  'conversations.attachments.importDropped': async (payload, ctx) => {
    const cid = payload?.cid;
    if (!safeId(cid)) throw new Error('invalid cid');
    const rawEntries = Array.isArray(payload?.entries) ? payload.entries.slice(0, 50) : [];
    const items: Array<{ displayName: string; info: unknown }> = [];
    const failed: Array<{ name: string; error: string }> = [];
    const granted = await import('../features/granted_roots');
    for (const raw of rawEntries) {
      const sourcePath = raw && typeof raw.path === 'string' ? raw.path : '';
      const name = raw && typeof raw.name === 'string' ? raw.name : '';
      if (!sourcePath || !path.isAbsolute(sourcePath)) {
        failed.push({ name, error: 'invalid path' });
        continue;
      }
      let stat: fs.Stats;
      try { stat = fs.lstatSync(sourcePath); }
      catch { failed.push({ name, error: 'not found' }); continue; }

      if (stat.isDirectory() && !stat.isSymbolicLink()) {
        // The snapshot is copied INTO the CogSeed data dir, so a credential or
        // system directory must never be staged there — same deny-list the
        // documented "grant a folder" flow uses.
        const reason = granted.denyReason(sourcePath);
        if (reason) { failed.push({ name, error: reason }); continue; }
        const result = await chatAttachments.importFolderAttachment(ctx.userId, cid, sourcePath);
        if (result.ok) items.push({ displayName: result.info.displayName || name, info: result.info });
        else failed.push({ name, error: (result as { error: string }).error });
        continue;
      }

      if (!stat.isFile()) { failed.push({ name, error: 'not a file' }); continue; }
      const result = await chatAttachments.importAttachmentFromPath(ctx.userId, cid, sourcePath);
      if (result.ok) items.push({ displayName: name || result.info.name, info: result.info });
      else failed.push({ name, error: (result as { error: string }).error });
    }
    return { items, failed };
  },

  'conversations.attachments.import': async (payload, ctx) => {
    const cid = payload?.cid;
    const sourcePath = payload?.path;
    if (!safeId(cid)) throw new Error('invalid cid');
    if (typeof sourcePath !== 'string' || !sourcePath) throw new Error('missing path');

    const norm = path.resolve(sourcePath);
    const allowedRoots = await _ipcFileSandboxAllowedRoots(ctx.userId, payload);
    const inSandbox = isPathAllowed(norm, allowedRoots);
    const inRecordedFile = !inSandbox && await _isConversationRecordedFile(ctx.userId, cid, norm);
    if (!inSandbox && !inRecordedFile) {
      throw new Error('path is outside the user workspace');
    }
    return chatAttachments.importAttachmentFromPath(ctx.userId, cid, norm);
  },

  'conversations.attachments.delete': async ({ cid, name }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    await chatAttachments.warmConversationSpace(ctx.userId, cid);
    if (!chatAttachments.isDraftAttachmentCid(cid) && !chatAttachments.isFolderAttachmentReference(name || '')) {
      await recycleBin.createAppRecycleBatchForCloudEntry(
        ctx.userId,
        chatAttachmentRelPath(ctx.userId, cid, name || '', null, chatAttachments.cachedConversationSpace(ctx.userId, cid)),
        'attachment',
      );
    }
    return chatAttachments.deleteAttachment(ctx.userId, cid, name || '');
  },

  'conversations.attachments.adopt': async ({ from_cid, to_cid }, ctx) => {
    if (!safeId(from_cid)) throw new Error('invalid from_cid');
    if (!safeId(to_cid)) throw new Error('invalid to_cid');
    return chatAttachments.adoptDraftAttachments(ctx.userId, from_cid, to_cid);
  },

  // Import a global Library (contexts) file into a composer draft pool —
  // the "@ Library" picker path. `cid` is the draft pool (main_chat /
  // projchat-<id>), not a real conversation yet; `relPath` is validated by
  // `resolveContextFileAbsPath` (traversal / hidden-segment / must-exist).
  'contexts.attachToDraft': async ({ relPath, cid, personalDraft } = {}, ctx) => {
    const draft = personalDraft === undefined ? null : readPersonalDraftHandle(personalDraft);
    if (draft ? cid !== draft.draftCid : !safeId(cid)) throw new Error('invalid cid');
    if (typeof relPath !== 'string' || !relPath.trim()) throw new Error('missing relPath');
    const absPath = contexts.resolveContextFileAbsPath(relPath);
    const st = fs.statSync(absPath);
    if (!st.isFile()) throw new Error('not_a_file');
    const res = draft ? await chatAttachments.importPersonalDraftPath(ctx.userId, draft, absPath, undefined, true)
      : await chatAttachments.importAttachmentFromPath(ctx.userId, cid, absPath);
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { info: res.info };
  },

  // Same as above but for a space-scoped Library file — resolves through
  // `resolveSpaceFileAbsPath`, which validates space ownership + name.
  'spaces.files.attachToDraft': async ({ spaceId, name, cid, personalDraft } = {}, ctx) => {
    const draft = personalDraft === undefined ? null : readPersonalDraftHandle(personalDraft);
    if (draft ? cid !== draft.draftCid || draft.spaceId !== spaceId : !safeId(cid)) throw new Error('invalid cid');
    if (!safeId(spaceId)) throw new Error('invalid spaceId');
    if (typeof name !== 'string' || !name.trim()) throw new Error('missing name');
    const resolved = await spaceFiles.resolveSpaceFileAbsPath(ctx.userId, spaceId, name);
    if (!resolved.ok) throw new Error((resolved as { error?: string }).error || 'not_found');
    const res = draft ? await chatAttachments.importPersonalDraftPath(ctx.userId, draft, resolved.absPath, undefined, true)
      : await chatAttachments.importAttachmentFromPath(ctx.userId, cid, resolved.absPath);
    if (!res.ok) throw new Error((res as { error: string }).error);
    return { info: res.info };
  },

  // ── Chat artifacts (interactive web-app bundles, served via chat-app://) ──
  // Open the artifact's index.html in the OS default browser (a `file://`
  // URL via `shell.openPath`). Path is resolved through
  // `chatArtifacts.resolveArtifactFilePath` so caller-supplied cid /
  // artifactId can only ever reach a file inside that artifact's pool.
  'conversations.artifacts.openExternal': async ({ cid, artifactId }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    const r = chatArtifacts.resolveArtifactFilePath(ctx.userId, String(cid), String(artifactId || ''), 'index.html');
    if (!r.ok) throw new Error((r as { error?: string }).error || 'artifact not found');
    const absPath = (r as { absPath: string }).absPath;
    const err = await shell.openPath(absPath);
    if (err) throw new Error(err);
    return { ok: true, path: absPath };
  },
  // Read-only health check used by the renderer to avoid displaying a stale
  // compacted-history preview as if it were a real interactive app.
  'conversations.artifacts.inspect': async ({ cid, artifactId }, ctx) => {
    if (!safeId(cid)) throw new Error('invalid cid');
    return chatArtifacts.inspectArtifactIndex(ctx.userId, String(cid), String(artifactId || ''));
  },
  // ── Agents ──
  'agents.list': async ({ summary } = {}, ctx) => {
    // P3394 local peers and AI team Agents share one directory. Reconcile
    // online peers before every directory read so a live external node cannot
    // remain invisible merely because its projection callback was missed.
    try {
      const { syncP3394TeamDirectory } = await import('../features/p3394_bridge/app-wiring');
      await syncP3394TeamDirectory();
    } catch {
      // Directory reads remain available if the bridge is not active yet.
    }
    // `force` is a renderer-cache concern: callers may need a fresh payload,
    // but ordinary navigation must not delete the validated on-disk Agent
    // catalog and reopen every agent.json. Actual definition mutations,
    // marketplace reconcile and sync already invalidate the main cache at
    // their write boundary.
    let agentList = summary === true || summary === '1'
      ? await agents.listAgentSummariesForUser(ctx.userId)
      : await agents.listAgentsForUser(ctx.userId);

    // 引导未完成时，过滤掉所有 CLI Agent（claude/codex/opencode/workbuddy）
    // 只有用户在引导中主动"连接"后，这些 Agent 才可见可用
    if (!onboardingState.getOnboardingCompleted()) {
      agentList = agentList.filter((agent) => {
        const runtime = agent && agent.runtime;
        // 过滤掉所有 CLI 类型的 Agent
        if (runtime && (runtime.kind === 'cli' || runtime.kind === 'p3394-gateway')) {
          return false;
        }
        return true;
      });
    }

    return { agents: agentList };
  },

  'agents.get': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const { refreshMarketplaceContentStatus } = await import('../features/marketplace/content-status-refresh');
    await refreshMarketplaceContentStatus(ctx.userId, 'agent', agent_id, { force: true });
    const agent = await agents.getAgentForUser(ctx.userId, agent_id);
    if (!agent) throw new Error('agent not found');
    return { agent };
  },

  // 「查看继承内容」入口。inheritance 为 null 表示这个 Agent 生成时还没有继承
  // 机制，渲染层必须把它和「继承为空」分开说，不能都显示成没继承任何东西。
  'agents.inheritance': async ({ agent_id } = {}, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const { readAgentInheritance } = await import('../features/agent_inheritance');
    return { ok: true, inheritance: await readAgentInheritance(ctx.userId, agent_id) };
  },

  'agents.create': async ({ name = '', description = '', description_zh, description_en, workflow = '', icon, color, runtime, category, output_format } = {}, ctx) => {
    return { agent: await agents.createCustomAgentForUser(ctx.userId, { name, description, description_zh, description_en, workflow, icon, color, runtime, category, output_format }) };
  },

  'agents.draft_personal_assistant': async (args, ctx) => {
    const { draftPersonalAssistant } = await import('../features/personal_assistant_draft');
    return draftPersonalAssistant(ctx.userId, args);
  },

  'agents.create_personal_assistant': async ({ name, description, icon, color, instructions }, ctx) => ({
    agent: await agents.createPersonalAssistantForUser(ctx.userId, { name, description, icon, color, instructions }),
  }),


  'agents.update': async ({ agent_id, updates }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const data = await agents.updateCustomAgentForUser(ctx.userId, agent_id, updates || {});
    if (!data) throw new Error('agent not found or read-only');
    return { agent: data };
  },

  'agents.delete': async ({ agent_id, recycle_native }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (recycle_native === true) {
      const assertCurrent = captureBotDesktopScope(ctx.userId);
      const { recycleNativeAssistant } = await import('../features/assistant_lifecycle/recycle-native');
      return { deleted: await recycleNativeAssistant(ctx.userId, agent_id, assertCurrent) };
    }
    await (await import('../features/eduseed_bot_lifecycle')).deleteManagedEduSeedBot(ctx.userId, agent_id);
    // P3394 外接智能体删除联动：先停掉其受管网关（否则节点会因心跳复活），
    // 再清掉团队投影映射（按 agent_id 清，覆盖 nodeId ≠ cli 的自报节点，
    // 避免残留映射让下次 hello 复用已删除的记录 / 重建同名 agent），最后
    // 抑制该节点的自动投影——孤儿网关进程的 hello 不得自动重建同名 agent。
    // 同 CLI 允许多个外接 agent 共享同一个受管网关：只有该 CLI 不再被任何
    // 剩余 agent 引用时才允许停进程与投影抑制，否则删一个会连累另一个。
    try {
      const target = await agents.getAgentForUser(ctx.userId, agent_id);
      const rt = target?.runtime as { kind?: string; cli?: string } | undefined;
      if (rt && rt.kind === 'p3394-gateway' && rt.cli) {
        const remaining = await agents.countP3394GatewayAgentsByCliForUser(ctx.userId, rt.cli, { excludeAgentId: agent_id });
        if (remaining === 0) {
          const { stopExternalGateway } = await import('../features/p3394_bridge/external-gateways');
          await stopExternalGateway(rt.cli);
          const { removeProjectionsForAgent, suppressNodeProjection } = await import('../features/p3394_bridge/team-projection');
          removeProjectionsForAgent(agent_id);
          suppressNodeProjection(rt.cli);
        } else {
          // 同 CLI 还有其他外接 agent：只清自己这条投影映射，不碰共享网关，
          // 也不抑制该节点的自动投影（剩余 agent 仍需靠 hello 复用映射）。
          const { removeProjectionsForAgent } = await import('../features/p3394_bridge/team-projection');
          removeProjectionsForAgent(agent_id);
        }
      }
    } catch (error) {
      log.warn('P3394 gateway stop on agent delete failed', { agent_id, error: error instanceof Error ? error.message : String(error) });
    }
    await recycleBin.createAppRecycleBatchForAgent(ctx.userId, agent_id);
    const deleted = await agents.deleteCustomAgentForUser(ctx.userId, agent_id);
    return { ok: true, deleted };
  },

  // Per-user enable/disable toggle. enabled=true clears the override; both
  // builtin and custom agents are toggleable (it's a personal preference,
  // not a spec mutation). Returns the resolved state for the renderer to
  // confirm the new value.
  'agents.setEnabled': async ({ agent_id, enabled }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
    // A tombstoned/deletion-pending assistant must not be toggled back to
    // enabled; final write stays under the lifecycle lock, after any gateway
    // side effect has been rejected by this first check.
    await assertAssistantLifecycleAvailable(ctx.userId, agent_id);
    // P3394 外接智能体停用联动：禁用即停托管网关（否则网关心跳继续、
    // peer 保持 online，与"已停用"的 UI 状态矛盾）；重新启用按需自愈
    // （下一次 turn 的 runP3394GatewayTurn 会自动拉起）。
    if (!enabled) {
      try {
        const target = await agents.getAgentForUser(ctx.userId, agent_id);
        const rt = target?.runtime as { kind?: string; cli?: string } | undefined;
        if (rt && rt.kind === 'p3394-gateway' && rt.cli) {
          // 同 CLI 允许多个外接 agent 共享网关：停用其中一个时，只有该
          // CLI 不再被任何剩余 agent 引用才停进程（否则禁用一个会把仍在
          // 使用的共享网关一并关掉）。
          const remaining = await agents.countP3394GatewayAgentsByCliForUser(ctx.userId, rt.cli, { excludeAgentId: agent_id });
          if (remaining === 0) {
            const { stopExternalGateway } = await import('../features/p3394_bridge/external-gateways');
            await stopExternalGateway(rt.cli);
          }
        }
      } catch (error) {
        log.warn('P3394 gateway stop on agent disable failed', { agent_id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    // The owning method takes final lifecycle admission around its write.
    await agents.setAgentEnabledForUser(ctx.userId, agent_id, enabled);
    return { ok: true, enabled };
  },

  'agents.cliProjectDir.get': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const info = await agents.getAgentCliProjectDirInfo(ctx.userId, agent_id);
    if (!info) throw new Error('agent not found');
    return { info };
  },

  'agents.cliProjectDir.set': async ({ agent_id, path: dirPath = '' }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (typeof dirPath !== 'string') throw new Error('path must be string');
    const info = await agents.setAgentCliProjectDir(ctx.userId, agent_id, dirPath);
    if (!info) throw new Error('agent not found');
    return { info };
  },

  'agents.chat.history': async ({ agent_id, limit = 500 }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    if (!(await agents.getAgentForUser(ctx.userId, agent_id))) throw new Error('agent not found');
    return { messages: await agents.getAgentChatMessages(ctx.userId, agent_id, limit) };
  },

  'agents.chat.clear': async ({ agent_id }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    return { cleared: await agents.clearAgentChat(ctx.userId, agent_id) };
  },

  'agents.chat.send': async ({ agent_id, content, model_text, attachments }, ctx) => {
    if (!agents.isValidAgentId(agent_id)) throw new Error('invalid agent_id');
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    return agents.sendToAgentEditChat(ctx.userId, agent_id, text, {
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  // ── Personal Ontology Groups ("记忆分组") ──
  'personalOntology.groups.list': async (_payload, ctx) => {
    const groups = await personalOntologyGroups.listGroups(ctx.userId);
    // 运行时附加模板显示名（渲染层层级展示用，不落盘）。显示名的唯一来源是
    // contract 的目录条目——不再让调用方各自查 T-box 常量。
    const contract = await import('../features/personal_ontology_contract');
    for (const g of groups) {
      if (!g.template_id) continue;
      const entry = contract.getRoleTemplateCatalogEntry(g.template_id);
      if (entry) g.template_name = entry.name;
    }
    return { groups };
  },
  'personalOntology.groups.create': async ({ title }, ctx) => {
    if (!title || typeof title !== 'string') throw new Error('missing title');
    return personalOntologyGroups.createGroup(ctx.userId, title);
  },
  'personalOntology.groups.rename': async ({ groupId, title }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!title || typeof title !== 'string') throw new Error('missing title');
    return personalOntologyGroups.renameGroup(ctx.userId, groupId, title);
  },
  'personalOntology.groups.delete': async ({ groupId }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    return personalOntologyGroups.deleteGroup(ctx.userId, groupId);
  },
  'personalOntology.groups.read': async ({ groupId }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    // 三种入参都要读得出来：contract opaque ref（@ Picker 新路径）、复合 id
    // （groupId::分节，历史草稿里的存量 token）、普通 group id。readOntologyEntry
    // 内部按 ref 前缀分流后统一走 readContentById，chat-use 侧零改动。
    const contract = await import('../features/personal_ontology_contract');
    return contract.readOntologyEntry(ctx.userId, groupId);
  },
  'personalOntology.groups.write': async ({ groupId, content }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    return personalOntologyGroups.writeGroupContent(ctx.userId, groupId, String(content ?? ''));
  },

  // 可 @ 引用的本体条目（普通分组 + 已安装模板的分节）。返回的 ref 是
  // PO contract 生成的 opaque 句柄：渲染层原样存、原样回传，不解析、不拼接。
  'personalOntology.entries.list': async (_payload, ctx) => {
    const contract = await import('../features/personal_ontology_contract');
    return { entries: await contract.listOntologyEntries(ctx.userId) };
  },

  // Personal ontology services retain their feature-level callers; IPC exposes
  // only the active routes below.

  // ── Personal Ontology Role Templates (角色模板) ──
  'personalOntology.templates.list': async (_payload, ctx) => {
    return { templates: await personalOntologyTemplateFiles.listTemplateStatus(ctx.userId) };
  },
  // 冲突台账：读取自带自愈——值已被用户删除的
  // 冲突行顺手清除，返回的每一条都仍然成立。
  'personalOntology.conflicts.list': async ({ groupId } = {}, ctx) => {
    const { listConflicts } = await import('../features/recall/ontology-conflicts');
    const conflicts = await listConflicts(ctx.userId, typeof groupId === 'string' && groupId ? groupId : undefined);
    return { ok: true, conflicts };
  },
  // ── 旧个人本体候选只作为过渡队列展示；接受必须先转入 Recall 共同审核，不能直写 USER.md / MEMORY.md。 ──
  'personalOntology.candidates.list': async ({ view } = {}, ctx) => {
    const data = await personalOntologyCandidates.listCandidates(ctx.userId);
    // corrupt（读侧结构化错误）：池文件坏档时如实带回，渲染层据此
    // 出「从备份恢复/重置」入口；写侧此时已被 corrupt-guard 拒绝。
    // 同时保留 candidates 与 candidate_updates，兼容两种消费方的字段名。
    const list = view === 'activity-queue' ? projectLegacyActivityCandidates(data.candidate_updates || []) : data.candidate_updates || [];
    return { ok: true, candidates: list, candidate_updates: list, ...(data.corrupt ? { corrupt: data.corrupt } : {}) };
  },
  // 旧版 personalOntology.candidates.confirm/reject 批量入口已退役；过渡候选
  // 通过 transferToRecall 进入 Recall 共同审核，之后由统一资产/本体流程处理。

  'personalOntology.templates.install': async ({ templateId, restoreData }, ctx) => {
    if (!templateId || typeof templateId !== 'string') throw new Error('missing templateId');
    return personalOntologyTemplateFiles.installTemplateFile(ctx.userId, templateId, restoreData === true);
  },
  'personalOntology.templates.hasArchive': async ({ templateId }, ctx) => {
    if (!templateId || typeof templateId !== 'string') throw new Error('missing templateId');
    return {
      hasArchive: personalOntologyTemplateFiles.templateHasArchive(ctx.userId, templateId),
      hasMemoryArchive: personalOntologyTemplateFiles.templateHasMemoryArchive(ctx.userId, templateId),
    };
  },
  'personalOntology.templates.uninstall': async ({ templateId, archiveMemory }, ctx) => {
    if (!templateId || typeof templateId !== 'string') throw new Error('missing templateId');
    return personalOntologyTemplateFiles.uninstallTemplateFile(ctx.userId, templateId, archiveMemory === true);
  },

  // ── Personal Ontology Group Fields (挖空表单字段，兼容复合 id) ──
  // groups.fields.list 与 groups.fields.remove 两条老通道
  // 已删——渲染层零调用；fields.list 的服务面 listFieldsByRef 仍被
  // ontology-conflicts 与候选确认消费。
  'personalOntology.groups.fields.append': async ({ groupId, fieldName, value, source, asOf, clearAsOf }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('missing value');
    // 时间锚三态：只做类型校验，语义校验在 features 的
    // resolveAsOfControl 唯一处（错误码原样回渲染层）。
    if (asOf !== undefined && typeof asOf !== 'string') throw new Error('invalid asOf');
    if (clearAsOf !== undefined && typeof clearAsOf !== 'boolean') throw new Error('invalid clearAsOf');
    return personalOntologyTemplateFiles.appendFieldValueToRef(
      ctx.userId, groupId, fieldName, value, typeof source === 'string' ? source : '手动',
      undefined,
      undefined,
      asOf === undefined && clearAsOf === undefined ? undefined : { asOf, clearAsOf },
    );
  },
  'personalOntology.groups.fields.setValue': async ({ groupId, fieldName, value, oldValue, asOf, clearAsOf }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('invalid value');
    if (asOf !== undefined && typeof asOf !== 'string') throw new Error('invalid asOf');
    if (clearAsOf !== undefined && typeof clearAsOf !== 'boolean') throw new Error('invalid clearAsOf');
    return personalOntologyTemplateFiles.setFieldValueToRef(
      ctx.userId, groupId, fieldName, String(oldValue ?? ''), value,
      asOf === undefined && clearAsOf === undefined ? undefined : { asOf, clearAsOf },
    );
  },
  // 断言核实档：标记/取消一条值的核实状态。
  // verified: false 取消 / true 有来源支持 / 'independent' 独立核实过。
  'personalOntology.groups.fields.verify': async ({ groupId, fieldName, value, verified }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('invalid value');
    const level: boolean | 'independent' = verified === 'independent' ? 'independent' : verified === true;
    return personalOntologyGroups.setFieldValueVerified(
      ctx.userId, groupId, fieldName, value, level,
    );
  },
  // 规则分类循环：无 → operation → preference → constraint → 无。
  'personalOntology.groups.fields.cycleRuleKind': async ({ groupId, fieldName, value }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('invalid value');
    return personalOntologyGroups.cycleFieldValueRuleKind(ctx.userId, groupId, fieldName, value);
  },
  // 已删除分组列表：无参，只校验转调 features
  // 恢复复用上面的 history.restore。
  // Keep the deleted-group query available to protocol callers.
  'personalOntology.groups.deleted.list': async (_payload, ctx) => {
    return { ok: true, deleted: personalOntologyGroups.listDeletedGroups(ctx.userId) };
  },
  // 组变更历史两条老通道已删（history.list /
  // history.restore）——渲染层 v2 面走 po.history.list /
  // po.history.restore（deleted 随 po.snapshot 下发）。
  // 敏感性：restricted 不进任务自动注入与世界模型。
  'personalOntology.groups.fields.sensitivity': async ({ groupId, fieldName, value, restricted }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('invalid value');
    return personalOntologyGroups.setFieldValueSensitivity(
      ctx.userId, groupId, fieldName, value, restricted === true,
    );
  },
  'personalOntology.groups.fields.removeValue': async ({ groupId, fieldName, value }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    if (typeof value !== 'string') throw new Error('missing value');
    return personalOntologyTemplateFiles.removeFieldValueToRef(ctx.userId, groupId, fieldName, value);
  },

  // ── Personal Ontology Group Entries (流水区，兼容复合 id) ──
  'personalOntology.groups.entries.remove': async ({ groupId, entryText }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (typeof entryText !== 'string') throw new Error('missing entryText');
    return personalOntologyTemplateFiles.removeEntryToRef(ctx.userId, groupId, entryText);
  },
  'personalOntology.groups.entries.promote': async ({ groupId, entryText, fieldName }, ctx) => {
    if (!groupId || typeof groupId !== 'string') throw new Error('missing groupId');
    if (typeof entryText !== 'string') throw new Error('missing entryText');
    if (!fieldName || typeof fieldName !== 'string') throw new Error('missing fieldName');
    return personalOntologyTemplateFiles.promoteEntryToRef(ctx.userId, groupId, entryText, fieldName);
  },

  // ── 个人本体 v2：po.* 干净通道。JSON 单文档存储上的
  //  全 id 寻址业务 API（src/main/features/po/api.ts）；旧 personalOntology.*
  //  通道保留（contract / @ 引用 / 候选管道等老消费方在用）。──
  'po.snapshot': async (_payload, ctx) => poApi.getPoSnapshot(ctx.userId),

  'po.groups.create': legacyPoWriteClosed,
  'po.groups.rename': legacyPoWriteClosed,
  'po.groups.delete': legacyPoWriteClosed,
  'po.groups.restore': legacyPoWriteClosed,
  'po.deleted.list': async (_payload, ctx) => ({ deleted: poApi.poListDeletedGroups(ctx.userId) }),

  'po.fields.create': legacyPoWriteClosed,
  'po.fields.rename': legacyPoWriteClosed,
  'po.fields.delete': legacyPoWriteClosed,
  'po.fields.setRelation': legacyPoWriteClosed,

  'po.values.add': legacyPoWriteClosed,
  'po.values.update': legacyPoWriteClosed,
  'po.values.delete': legacyPoWriteClosed,

  'po.entries.add': legacyPoWriteClosed,
  'po.entries.delete': legacyPoWriteClosed,
  'po.entries.promote': legacyPoWriteClosed,

  'po.templates.status': async (_payload, ctx) => ({ templates: await poApi.poListTemplateStatus(ctx.userId) }),
  'po.templates.install': legacyPoWriteClosed,
  'po.templates.uninstall': legacyPoWriteClosed,
  'po.templates.archiveInfo': async ({ templateId }, ctx) => {
    if (typeof templateId !== 'string' || !safeId(templateId)) throw new Error('missing templateId');
    return poApi.poTemplateArchiveInfo(ctx.userId, templateId);
  },

  'po.history.list': async ({ groupId }, ctx) => {
    if (!safeId(groupId)) throw new Error('missing groupId');
    return { history: poApi.poListHistory(ctx.userId, groupId) };
  },
  'po.history.restore': legacyPoWriteClosed,

  'po.candidates.confirm': async ({ candidateId, dest, acknowledgeConflict }, ctx) => {
    void candidateId; void dest; void acknowledgeConflict; void ctx;
    throw new Error('legacy personal ontology candidate confirmation is disabled; transfer it to the common Recall review first');
  },
  'po.candidates.reject': async ({ candidateId }, ctx) => {
    if (typeof candidateId !== 'string' || !candidateId) throw new Error('missing candidateId');
    return personalOntologyCandidates.rejectCandidate(ctx.userId, candidateId);
  },

  'po.data.export': async (_payload, ctx) => ({ markdown: poApi.poExportMarkdown(ctx.userId) }),
  'po.data.importPreview': async ({ text }, ctx) => {
    if (typeof text !== 'string') throw new Error('missing text');
    return poApi.poImportPreview(ctx.userId, text);
  },
  'po.data.importApply': legacyPoWriteClosed,

  // ── 桥接注册：renderer 引用但漏注册的通道（纯转发到现成能力，
  //  零逻辑变更；功能等同 renderer 期望语义）。──
  'agents.builtin.delete': async ({ agent_id }, ctx) => {
    if (!agent_id || typeof agent_id !== 'string') throw new Error('missing agent_id');
    return marketplace.uninstallMarketplaceAgentForUser(ctx.userId, agent_id);
  },

  'skills.builtin.delete': async ({ id }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('missing id');
    return marketplace.uninstallMarketplaceSkillForUser(ctx.userId, id);
  },

  'spaces.files.officeHtml': async ({ spaceId, name }, ctx) => {
    if (!spaceId || typeof spaceId !== 'string') throw new Error('missing spaceId');
    if (!name || typeof name !== 'string') throw new Error('missing name');
    return spaceFiles.readSpaceOfficeHtml(ctx.userId, spaceId, name);
  },

  'prefs.getTaskNotifications': async () => ({
    ok: true,
    enabled: appConfig.getTaskNotificationsEnabled(),
  }),

  'prefs.setTaskNotifications': async ({ enabled }) => {
    appConfig.setTaskNotificationsEnabled(enabled === true);
    return { ok: true, enabled: appConfig.getTaskNotificationsEnabled() };
  },

  'prefs.openTaskNotificationSettings': async () => {
    const url = notificationPermissions.systemNotificationSettingsUrl(process.platform, app.getName());
    if (url) void shell.openExternal(url);
    return { ok: true };
  },

  'skills.list': async ({ force } = {}, ctx) => {
    if (force === true || force === '1') skills.clearSkillListCacheForUser(ctx.userId);
    return { skills: await skills.listSkillsForLibrary(ctx.userId) };
  },

  'skills.read': async ({ source, id, file = 'SKILL.md' }, ctx) => {
    if (source !== 'marketplace' && source !== 'builtin' && source !== 'custom') throw new Error('invalid source');
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return skills.readSkillFileForUser(ctx.userId, source, id, file);
  },

  'skills.checkDeclaration': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const found = await skills.getSkillForEditForUser(ctx.userId, id);
    if (!found || found.source !== 'custom') throw new Error('only custom skills can be pre-checked');
    const declarationCheck = await skillReverify.checkDeclaration(found.dir, id);
    return { declarationCheck };
  },

  /** Deep re-verify one installed skill and persist the verdict. Backs the
   *  "重新检查" action on the skills panel. */
  'skills.trust.reverify': async ({ skillId, force } = {}, ctx) => {
    // Scannable, not merely valid: external (`claude:`/`codex:`) skills are
    // scanned read-only and their receipt lives in OUR local store.
    if (!skills.isScannableSkillId(skillId)) throw new Error('invalid skill id');
    return { result: await skillReverify.reverifySkillDeep(ctx.userId, skillId, { force: force === true }) };
  },

  /** Cancel an in-flight deep re-verify for one skill. A cancelled scan writes
   *  no receipt: "we stopped" must never become a verdict. */
  'skills.trust.cancel': async ({ skillId } = {}, ctx) => {
    if (!skills.isScannableSkillId(skillId)) throw new Error('invalid skill id');
    return { canceled: skillReverify.cancelReverify(ctx.userId, skillId) };
  },

  /** Receipts on record, for a trust/audit surface. */
  'skills.trust.list': async (_args, ctx) => {
    // Display projection: the panel shows a security verdict, so it needs
    // `securityNotable` (a `risk` record can be declaration hygiene only) and it
    // must not re-derive that judgement in the renderer — see `skill_verdict.ts`.
    return { receipts: skillTrust.listReceiptsForDisplay(ctx.userId) };
  },

  /** Run the generation admission gate on one custom skill and return
   *  a renderer-safe verdict for the unified import-check popup. Source-
   *  preserving: no shape escalation, no refusal receipt — the caller decides
   *  what to do with the verdict (the import paths already rolled back or
   *  kept content in main). */
  /** SKILL 自进化：列表 / 提交有界补丁 / 人工确认。
   *  补丁永远只落 staged 灰度，不覆盖生产正文；确认必须带用户实际点击的
   *  时间戳，没有它就当没确认。 */
  'skills.evolution.list': async ({ skillId, limit } = {}, ctx) => {
    const { listSkillEvolutionProposals } = await import('../features/skill_evolution/service');
    return { proposals: listSkillEvolutionProposals(ctx.userId, {
      ...(typeof skillId === 'string' && skillId ? { skillId } : {}),
      ...(Number.isFinite(Number(limit)) ? { limit: Math.min(Math.max(Number(limit), 1), 200) } : {}),
    }) };
  },

  'skills.evolution.propose': async ({ skillId, rationale, evidenceRefs, baseVersion, patch } = {}, ctx) => {
    if (typeof skillId !== 'string' || !skillId) throw new Error('invalid skill id');
    if (typeof rationale !== 'string' || !rationale.trim()) throw new Error('rationale is required');
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('invalid patch');
    const { proposeSkillEvolution } = await import('../features/skill_evolution/service');
    return { result: await proposeSkillEvolution(ctx.userId, {
      skillId,
      rationale: rationale.slice(0, 2_000),
      ...(Array.isArray(evidenceRefs)
        ? { evidenceRefs: evidenceRefs.filter((row): row is string => typeof row === 'string').slice(0, 32) } : {}),
      ...(typeof baseVersion === 'string' && baseVersion ? { baseVersion } : {}),
      patch: patch as never,
    }) };
  },

  'skills.evolution.confirm': async ({ skillId, proposalId, acknowledgedAt } = {}, ctx) => {
    if (typeof skillId !== 'string' || !skillId) throw new Error('invalid skill id');
    if (typeof proposalId !== 'string' || !proposalId) throw new Error('invalid proposal id');
    if (typeof acknowledgedAt !== 'string' || !acknowledgedAt.trim()) throw new Error('explicit user acknowledgement is required');
    const { confirmSkillEvolution } = await import('../features/skill_evolution/service');
    return { result: await confirmSkillEvolution(ctx.userId, skillId, proposalId, { userId: ctx.userId },
      { rendererAcknowledgement: { acknowledgedAt } }) };
  },

  /** 显式晋升：confirmed 补丁经用户再次确认后落 live 正文（夜间链路止于 staged；
   *  任务内即时演进由 KSTAR 自动确认并晋升）。 */
  'skills.evolution.promote': async ({ skillId, proposalId, acknowledgedAt } = {}, ctx) => {
    if (typeof skillId !== 'string' || !skillId) throw new Error('invalid skill id');
    if (typeof proposalId !== 'string' || !proposalId) throw new Error('invalid proposal id');
    if (typeof acknowledgedAt !== 'string' || !acknowledgedAt.trim()) throw new Error('explicit user acknowledgement is required');
    const { promoteConfirmedSkillEvolution } = await import('../features/skill_evolution/service');
    return { result: await promoteConfirmedSkillEvolution(ctx.userId, skillId, proposalId, { acknowledgedAt }) };
  },

  'skills.evolution.reject': async ({ skillId, proposalId, reason } = {}, ctx) => {
    if (typeof skillId !== 'string' || !safeId(skillId)) throw new Error('invalid skill id');
    if (typeof proposalId !== 'string' || !safeId(proposalId)) throw new Error('invalid proposal id');
    if (reason !== undefined && (typeof reason !== 'string' || reason.length > 500)) throw new Error('invalid rejection reason');
    const account = captureSessionAccountGuard(ctx.userId);
    const { rejectSkillEvolution } = await import('../features/skill_evolution/service');
    const result = await rejectSkillEvolution(ctx.userId, skillId, proposalId, {
      ...(typeof reason === 'string' && reason.trim() ? { reason: reason.trim() } : {}),
      assertCurrent: account,
    });
    account();
    if (!result.rejected) throw new Error(result.reason || 'skill evolution rejection failed');
    return { result, proposal: result.proposal };
  },

  'skills.evolution.rollback': async ({ skillId, proposalId } = {}, ctx) => {
    if (typeof skillId !== 'string' || !skillId) throw new Error('invalid skill id');
    if (typeof proposalId !== 'string' || !proposalId) throw new Error('invalid proposal id');
    const { rollbackSkillEvolutionForKstar } = await import('../features/skill_evolution/service');
    return {
      ok: true,
      ...await rollbackSkillEvolutionForKstar(ctx.userId, skillId, proposalId, 'user rollback from cognition skill page'),
    };
  },

  /** 「转为认知技能」：把一份官方原件（Hub 市场副本或系统自带能力）派生为认知副本，
   *  原件保留、两份并存。后果提示由渲染层展示并取得确认（FR-054），主进程只校验 confirmed。
   *  source 缺省为市场；系统自带能力传 source:'system'，contentId 即系统技能 id。 */
  'skills.forkToCustom': async ({ contentId, confirmed, source } = {}, ctx) => {
    if (typeof contentId !== 'string' || !contentId) throw new Error('invalid content id');
    const fork = await import('../features/marketplace/fork-to-custom');
    const result = source === 'system'
      ? await fork.forkSystemSkillToCustom(ctx.userId, contentId, { confirmed: confirmed === true })
      : await fork.forkOfficialSkillToCustom(ctx.userId, contentId, { confirmed: confirmed === true });
    return { result };
  },

  'skills.admit': async ({ skillId }, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const { admitCustomSkill } = await import('../features/security/custom-skill-admission');
    const admission = await admitCustomSkill(ctx.userId, skillId);
    return {
      admission: {
        outcome: admission.outcome,
        reason: admission.reason ?? null,
        escalatedSkillShape: admission.escalatedSkillShape,
        ...(admission.scan ? { scan: admission.scan } : {}),
      },
    };
  },

  /** Guardrail status snapshot for the 安全与信任 settings page. Coarse
   *  status/version data only — no findings text, no paths. */
  'skills.security.status': async () => {
    const { guardrailStatus } = await import('../features/security/guardrail-status');
    return { status: guardrailStatus() };
  },

  /** Path-level composition risk across the installed library.
   *
   *  Every other surface answers "is this one skill dangerous". This answers a
   *  question no single-skill report can: two skills that each pass, but whose
   *  capabilities compose into a harmful path (read a credential here, send it
   *  there). Bounded and cached — see features/security/composition.ts.
   */
  'skills.security.composition': async (_args, ctx) => {
    const { libraryComposition } = await import('../features/security/composition');
    return libraryComposition(ctx.userId);
  },

  /** Full-detail security report for one skill, for the 安全与信任 panel.
   *
   *  The panel used to show only the score from the last receipt, so a user
   *  reading "78/100" had no way to ask "why". This runs the engine's detail
   *  path on demand (the install path deliberately does not carry findings)
   *  and returns a renderer-safe shape. Read-only: it never changes a verdict.
   */
  'skills.security.report': async ({ skillId } = {}, ctx) => {
    if (!skills.isScannableSkillId(skillId)) throw new Error('invalid skill id');
    const { reportForSkill } = await import('../features/security/security-report');
    return reportForSkill(ctx.userId, skillId);
  },

  /** Accept one finding's risk, with a reason and an expiry. */
  'skills.security.accept': async ({ skillId, fingerprint, ruleId, file, reason, days, severity } = {}, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const { acceptFinding } = await import('../features/security/security-report');
    return acceptFinding(ctx.userId, {
      skillId,
      fingerprint: String(fingerprint || ''),
      ruleId: String(ruleId || ''),
      file: String(file || ''),
      reason: String(reason || ''),
      days: Number(days),
      severity: String(severity || ''),
    });
  },

  /** Revoke a previously accepted risk. */
  'skills.security.revoke': async ({ skillId, fingerprint } = {}, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const { revokeFinding } = await import('../features/security/security-report');
    return revokeFinding(ctx.userId, skillId, String(fingerprint || ''));
  },

  /** Risk acceptances on record for one skill. */
  'skills.security.acceptances': async ({ skillId } = {}, ctx) => {
    if (!skills.isScannableSkillId(skillId)) throw new Error('invalid skill id');
    const { listAcceptances } = await import('../features/security/security-report');
    return { acceptances: listAcceptances(ctx.userId, skillId) };
  },

  /** Export a security report through the real save dialog, then write it.
   *
   *  Returns the chosen path because the previous implementation returned text
   *  and let the renderer download it through a blob `<a download>` anchor.
   *  Electron cancels that silently without a `will-download` handler: the
   *  toast said "exported" and no file existed. Writing from main is the same
   *  path every other export in this app already takes, and it is the only one
   *  that can report where the bytes went.
   *
   *  `skillId` absent = the library-wide receipts summary.
   */
  'skills.security.saveExport': async ({ skillId, format } = {}, ctx) => {
    const { reportForSkill, serializeReport, serializeReceiptsReport } =
      await import('../features/security/security-report');
    let artifact: { content: string; filename: string; mime: string };
    if (skillId) {
      if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
      const wanted = String(format || 'json');
      if (!['json', 'sarif', 'csv', 'markdown'].includes(wanted)) throw new Error('invalid format');
      const result = await reportForSkill(ctx.userId, skillId);
      if (!result.ok || !result.evidence) return { ok: false, reason: result.reason || 'scan_failed' };
      artifact = serializeReport(result.evidence, wanted as 'json');
    } else {
      artifact = await serializeReceiptsReport(ctx.userId);
    }
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options = {
      title: t('dialogs.security_export.title'),
      defaultPath: path.join(app.getPath('downloads'), artifact.filename),
      filters: [{ name: t('dialogs.security_export.filter'), extensions: [artifact.filename.split('.').pop() || 'json'] }],
    };
    const { canceled, filePath } = parent
      ? await dialog.showSaveDialog(parent, options)
      : await dialog.showSaveDialog(options);
    if (canceled || !filePath) return { ok: true, canceled: true };
    try {
      await fs.promises.writeFile(filePath, artifact.content, 'utf8');
    } catch (err) {
      log.warn('security export write failed', { error: (err as Error).message });
      return { ok: false, reason: 'write_failed' };
    }
    return { ok: true, canceled: false, path: filePath };
  },

  /** 事后人工放行（技能级、有到期日、写明理由）。
   *
   *  与逐条「接受风险」分开：那条通道对 critical/high 关闭，因为逐条消音会把
   *  发现本身变成噪声。这里不改判定、不隐藏发现，只让加载闸门承认「用户看过
   *  并且选择继续」，到期自动重新生效。
   */
  'skills.security.grantOverride': async ({ skillId, reason, days } = {}, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const { grantLoadOverride } = await import('../features/skill_reverify');
    return grantLoadOverride(ctx.userId, skillId, { reason, days });
  },

  'skills.security.revokeOverride': async ({ skillId } = {}, ctx) => {
    if (!skills.isValidSkillId(skillId)) throw new Error('invalid skill id');
    const { revokeLoadOverride } = await import('../features/skill_reverify');
    return revokeLoadOverride(ctx.userId, skillId);
  },

  'skills.writeFile': async ({ id, file, content }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (!file) throw new Error('missing file');
    // Routes to custom in normal mode; in dev, built-in writes are accepted
    // and dual-write (src + data) via the dev module.
    const ok = await skills.writeSkillFileForEditForUser(ctx.userId, id, file, content || '');
    if (!ok) throw new Error(t('errors.skill_write_failed'));
    return { written: true };
  },

  'skills.tree': async ({ source, id }, ctx) => {
    if (source !== 'marketplace' && source !== 'builtin' && source !== 'custom') throw new Error('invalid source');
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return skills.listSkillTreeForUser(ctx.userId, source, id);
  },

  'skills.create': async ({ name, description, category }, ctx) => {
    return { skill: await skills.createCustomSkillForUser(ctx.userId, name, description || '', category || '') };
  },

  'skills.pickImportDir': async () => {
    // Runs in main; show a native directory picker attached to the focused
    // BrowserWindow so the dialog is modal to CogSeed.
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory'],
      title: t('dialog.choose_skill_source_directory'),
    };
    const res = parent
      ? await dialog.showOpenDialog(parent, opts)
      : await dialog.showOpenDialog(opts);
    if (res.canceled || !res.filePaths?.length) return { cancelled: true };
    return { cancelled: false, path: res.filePaths[0] };
  },

  'skills.createFromUrl': async ({ name, description, url }, ctx) => {
    const r = await skills.createFromUrlForUser(ctx.userId, name ?? null, description ?? null, String(url || ''));
    if (!r.ok) return r;
    return { skill: r.skill, skills: r.skills, seedModelText: r.seedModelText, seedMessage: r.seedMessage };
  },

  'skills.createFromDir': async ({ name, description, srcDir, force }, ctx) => {
    const r = await skills.createFromDirForUser(ctx.userId, name ?? null, description ?? null, String(srcDir || ''), { force: force === true });
    if (!r.ok) return r;
    // Forward the scan evidence on success too: the unified import-check
    // popup shows the verdict for folder imports, and a pass with no visible
    // evidence is indistinguishable from no check at all.
    return {
      skill: r.skill, skills: r.skills, seedModelText: r.seedModelText, seedMessage: r.seedMessage,
      ...(r.securityPass ? { securityPass: r.securityPass } : {}),
      ...(r.securityScan ? { securityScan: r.securityScan } : {}),
      ...(r.securityBlocked === true ? { securityBlocked: true } : {}),
      ...(r.securityUnavailable === true ? { securityUnavailable: true } : {}),
    };
  },

  'skills.discardImportDraft': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return { discarded: await skills.discardImportDraftIfPristineForUser(ctx.userId, id) };
  },

  'skills.update': async ({ id, updates, skipRename }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const data = await skills.updateCustomSkillForUser(ctx.userId, id, updates || {}, { skipRename: !!skipRename });
    if (!data) throw new Error('skill not found');
    return { skill: data };
  },

  'skills.updateForEdit': async ({ id, updates }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const data = await skills.applySkillMetadataForEditForUser(ctx.userId, id, updates || {});
    if (!data.ok) {
      return {
        ok: false,
        error: data.reason || 'skill not found or read-only',
        report: data.report,
      };
    }
    return {
      skill: { id: data.skillId, name: data.name },
      written: data.written,
      report: data.report,
    };
  },

  'skills.delete': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    await recycleBin.createAppRecycleBatchForSkill(ctx.userId, id);
    return { deleted: await skills.deleteCustomSkillForUser(ctx.userId, id) };
  },

  // Per-user enable/disable toggle. Builtin and custom both toggleable (it's
  // a personal preference, not a spec mutation). Wrapper handles the
  // _invalidateSkillListCache + invalidateCoreAgentSkills chain so the next
  // runner build re-renders the skills system-prompt block.
  'skills.setEnabled': async ({ id, enabled }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean');
    skills.setSkillEnabledForUser(ctx.userId, id, enabled);
    // 认知技能的本体指针跟随能力开关：启用 active / 停用 paused。
    // 非认知技能没有指针，sync 内部直接 no-op。
    void import('../features/cognition/skill-home')
      .then((m) => m.syncSkillReferenceStatusForUser(ctx.userId, id, enabled))
      .catch(() => undefined);
    return { ok: true, enabled };
  },

  'skills.get': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const skill = await skills.getCustomSkillForUser(ctx.userId, id);
    if (!skill) throw new Error('skill not found');
    return { skill };
  },

  'skills.chat.history': async ({ id, limit = 500 }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    if (!(await skills.getSkillForEditForUser(ctx.userId, id))) throw new Error('skill not found');
    return { messages: await skills.getSkillChatMessages(ctx.userId, id, limit) };
  },

  'skills.chat.clear': async ({ id }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    return { cleared: await skills.clearSkillChat(ctx.userId, id) };
  },

  'skills.chat.send': async ({ id, content, model_text, attachments }, ctx) => {
    if (!skills.isValidSkillId(id)) throw new Error('invalid skill id');
    const text = (content || '').trim();
    if (!text) throw new Error('empty message');
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    return skills.sendToSkillChat(ctx.userId, id, text, {
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    });
  },

  // ── Marketplace ──
  // Listing + detail + install endpoints hit the public Server catalog; categories are served
  // from the local biz cache when callers pass `local_only`, otherwise refreshed on stale cache.
  'marketplace.categories': async (opts = {}) => ({
    list: await marketplaceBiz.getMarketplaceCategories({
      localOnly: !!opts.local_only,
      forceRefresh: !!opts.force_refresh,
    }),
  }),

  'marketplace.listAgents': async (opts = {}) => marketplace.listMarketplaceAgents(opts),

  'marketplace.listSkills': async (opts = {}) => marketplace.listMarketplaceSkills(opts),

  // Narrow final-use status probe. It checks one installed marketplace item,
  // never the whole manifest; custom/local ids return without network I/O.
  'marketplace.refreshContentStatus': async ({ kind, id }, ctx) => {
    if ((kind !== 'agent' && kind !== 'skill') || typeof id !== 'string' || !safeId(id)) {
      throw new Error('invalid marketplace content');
    }
    const { refreshMarketplaceContentStatus } = await import('../features/marketplace/content-status-refresh');
    return refreshMarketplaceContentStatus(ctx.userId, kind, id, { force: true });
  },

  // Curated open-source projects catalog (read-only). Returns { list, total, categories }.
  'marketplace.listProjects': async (opts = {}) => marketplace.listMarketplaceProjects(opts),

  // Detail endpoints (cache-first) — used by the marketplace panel's detail view to render
  // full content. Caller passes the list-row's (version, freshness timestamp) so we can short-circuit
  // on a hot cache. Sweep is invoked once per openMarketplace at the entry point.
  'marketplace.detailAgent': async ({ id, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.getAgentDetailForUser(ctx.userId, id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    });
  },

  'marketplace.detailSkill': async ({ id, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.getSkillDetailForUser(ctx.userId, id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    });
  },

  'marketplace.installAgent': async ({ id, name, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion, force, acceptSecurityRisk }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.installMarketplaceAgentForUser(ctx.userId, id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    }, { force: force === true, name: typeof name === 'string' ? name : undefined, acceptSecurityRisk: acceptSecurityRisk === true });
  },

  /** "将同时安装"确认框的只读预览；与安装共用同一份依赖规划。 */
  'marketplace.agentInstallPlan': async ({ id, version, published_at, updated_at, min_app_version }) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.previewAgentInstallPlan(id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
    });
  },

  'marketplace.installSkill': async ({ id, name, version, published_at, updated_at, min_app_version, minAppVersion, min_version, minVersion, min_pc_version, minPcVersion, force, acceptSecurityRisk }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (typeof version !== 'string' || typeof published_at !== 'number') {
      throw new Error('version + published_at required');
    }
    return marketplace.installMarketplaceSkillForUser(ctx.userId, id, {
      version, published_at,
      ...(typeof updated_at === 'number' ? { updated_at } : {}),
      ...(typeof min_app_version === 'string' ? { min_app_version } : {}),
      ...(typeof minAppVersion === 'string' ? { minAppVersion } : {}),
      ...(typeof min_version === 'string' ? { min_version } : {}),
      ...(typeof minVersion === 'string' ? { minVersion } : {}),
      ...(typeof min_pc_version === 'string' ? { min_pc_version } : {}),
      ...(typeof minPcVersion === 'string' ? { minPcVersion } : {}),
    }, { force: force === true, name: typeof name === 'string' ? name : undefined, acceptSecurityRisk: acceptSecurityRisk === true });
  },

  // Uninstall is non-dev: wipes the local install copy + manifest entry. Does NOT touch the
  // server row (`marketplace_dev.deleteMarketplace*` does that, dev-only).
  'marketplace.uninstallAgent': async ({ id }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    return marketplace.uninstallMarketplaceAgentForUser(ctx.userId, id);
  },

  'marketplace.uninstallSkill': async ({ id }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    return marketplace.uninstallMarketplaceSkillForUser(ctx.userId, id);
  },

  // Entry-point housekeeping for the marketplace panel: sweep stale + over-sized cache entries.
  // Cheap (O(N entries) stat), so it's safe to call once per openMarketplace from the renderer.
  'marketplace.sweepCache': async (_args, ctx) => ({ bytes_freed: await marketplaceCache.sweepIfNeededForUser(ctx.userId) }),

  // Renderer queries this once at startup to learn the current reconcile state, then subscribes
  // to push-events `marketplace:reconcile-status` for in-flight progress. See main/index.ts
  // boot wiring + features/marketplace_reconcile.ts::subscribeReconcileStatus.
  'marketplace.reconcileStatus': async () => marketplaceReconcile.getReconcileStatus(),

  // 用户打开目录页时触发更新检查。
  // 只转达时机，不带任何参数——频率闸门（6 小时）仍在 `checkServerUpdatesForInstalls` 里，
  // 本通道不能用来绕过它。不回检查结果：检查不打断用户。
  'marketplace.requestCheck': async () => marketplaceReconcile.requestInstallReconcile('catalog-opened'),

  // Persistent listing-grid cache so cold starts don't show a blank panel. Renderer hydrates
  // from this on `openMarketplace` and writes back after every fresh /list response. See
  // `marketplace_cache.ts::{getListingsCache,setListingsCache}`.
  'marketplace.getListingsCache': async (_args, ctx) => marketplaceCache.getListingsCacheForUser(ctx.userId),

  'marketplace.setListingsCache': async ({ entries }, ctx) => {
    if (!entries || typeof entries !== 'object') throw new Error('entries required');
    await marketplaceCache.setListingsCacheForUser(ctx.userId, entries);
    return { ok: true as const };
  },

  'marketplace.mergeListingsCache': async ({ entries }, ctx) => {
    if (!entries || typeof entries !== 'object') throw new Error('entries required');
    await marketplaceCache.mergeListingsCacheForUser(ctx.userId, entries);
    return { ok: true as const };
  },

  // Detail-page file viewer (skill kind only — agent payload is fully in the detail response).
  'marketplace.cacheSkillFiles': async ({ id }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    return { list: await marketplaceCache.listSkillCacheFilesForUser(ctx.userId, id) };
  },

  'marketplace.cacheSkillRead': async ({ id, file }, ctx) => {
    if (!id || typeof id !== 'string') throw new Error('id required');
    if (!file || typeof file !== 'string') throw new Error('file required');
    const content = await marketplaceCache.readSkillCacheFileForUser(ctx.userId, id, file);
    return { content: content || '' };
  },

  // ── Global recycle bin (sync tombstones + in-app deletes) ──
  'recycle.list': async (_payload, ctx) => ({
    batches: await recycleBin.listRecycleBatches(ctx.userId),
  }),

  'recycle.restore': async ({ id }, ctx) => {
    const res = await recycleBin.restoreRecycleBatch(ctx.userId, String(id || ''));
    if (!res.batch) throw _codedError('recycle_batch_not_found');
    const changed = Array.from(new Set([
      ...res.restored_paths,
      ...res.skipped_paths,
      ...res.reactivated_paths,
    ]));
    await _afterRecycleRestore(ctx, changed);
    if (res.batch.kind === 'agent' && changed.length) broadcastToRenderer('packages:eduseed-bot-changed', {});
    return {
      ok: true,
      restored: changed.length,
      restored_paths: res.restored_paths,
      skipped_paths: res.skipped_paths,
      failed_paths: res.failed_paths,
      reactivated_paths: res.reactivated_paths,
    };
  },

  'recycle.delete': async ({ id }, ctx) => {
    const { deleted } = await recycleBin.deleteRecycleBatch(ctx.userId, String(id || ''));
    return { deleted };
  },

  // ── Cache (clearable umbrella under `<uid>/local/cache/<bucket>/`) ──
  'cache.listClearable': async () => ({ list: await cacheClearable.listClearableBuckets() }),

  'cache.clearBucket': async ({ name }) => {
    if (!name || typeof name !== 'string') throw new Error('name required');
    return { bytes_freed: await cacheClearable.clearBucket(name) };
  },

  'cache.clearAll': async () => ({ bytes_freed: await cacheClearable.clearAllClearable() }),

  // ── Contexts (user-owned directory tree; vectorized via kb_indexer) ──
  'contexts.tree': async (_payload, ctx) => ({ tree: await contexts.listContextsTreeForUser(ctx.userId) }),

  'contexts.read': async ({ path }) => {
    return contexts.readContextFile(path || '');
  },

  'contexts.index': async () => ({
    markdown: await contexts.getContextIndexMarkdown(),
    entries: await contexts.getContextIndexEntries(),
  }),

  // Create / overwrite a text file (md/txt/json/...).
  'contexts.write': async ({ path, content, createOnly }, ctx) => {
    return contexts.writeContextFileForUser(ctx.userId, path || '', content || '', { createOnly: createOnly === true });
  },

  // Edit an existing text file (refuses to create).
  'contexts.update': async ({ path, content }) => {
    return contexts.updateContextFile(path || '', content || '');
  },

  // Save an uploaded file (binary-safe: pdf / docx / image / text). The shim
  // encodes the target path in the `X-Filename` header and turns it into
  // `name` on this side; payload may also arrive with an explicit `path`
  // (direct programmatic callers). `data` is base64 (renderer can't cross
  // contextBridge with Buffer).
  'contexts.upload': async (payload) => {
    const target = payload?.path || payload?.name || '';
    const data = payload?.data;
    if (typeof data === 'string' && data.length > 12 * 1024 * 1024) {
      return { ok: false, error: 'large uploads require path-based import', code: 'E_IMPORT_PATH_REQUIRED' };
    }
    const buf = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.from(data || []);
    return contexts.uploadContextFile(target, buf);
  },

  // 「文件已存在」弹窗上的「仍要导入一份」：凭被去重拦下时发的 token，把那份本地
  // 文件再复制成本库里的一个新名字（显式覆盖，见 contexts.importContextFileAsDuplicate）。
  'contexts.importDuplicateAnyway': async ({ token } = {}, ctx) => {
    if (ctx.userId !== users.getActiveUserId()) return { ok: false, error: 'duplicate import token expired', code: 'E_IMPORT_TOKEN' };
    return contexts.importContextFileAsDuplicate(String(token || ''));
  },

  // KB 问答附件选择：返回本地文件路径元数据（挂载卡片 + askStream 读内容）。
  'kbqa.attachPick': async ({ extensions } = {}) => {
    const rawExts = Array.isArray(extensions) ? extensions : CHAT_PICK_EXTENSIONS;
    const picked = await _pickLocalFiles('选择附件', rawExts, true);
    const files = picked.map((filePath) => {
      let bytes = 0;
      try { bytes = fs.statSync(filePath).size; } catch { bytes = 0; }
      return { name: path.basename(filePath), path: filePath, size: bytes };
    });
    return { files };
  },

  'contexts.pickAndUpload': async ({ targetDir } = {}, ctx) => {
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    const picked = await _pickLocalFiles('Choose files', CONTEXT_PICK_EXTENSIONS, true, /* seedWorkspaceOnFirstOpen */ true);
    assertCurrent();
    const results = [];
    for (const filePath of picked) {
      assertCurrent();
      const name = path.basename(filePath);
      const ext = path.extname(name).toLowerCase();
      let bytes = 0;
      try { bytes = fs.statSync(filePath).size; } catch { bytes = 0; }
      try {
        const target = _targetInDir(targetDir, name);
        if (contexts.hasHiddenContextPathSegment(target)) {
          results.push({ ok: false, name, target, bytes, ext, reason: 'hidden' });
          continue;
        }
        if (!contexts.isSupportedContextFileName(target)) {
          results.push({ ok: false, name, target, bytes, ext, reason: 'ext' });
          continue;
        }
        const res = await contexts.importContextFileFromPath(target, filePath, { assertCurrent });
        results.push({ name, target, bytes, ext, ...res });
      } catch (err) {
        results.push({ ok: false, name, bytes, ext, error: (err as Error)?.message || String(err) });
      }
    }
    return { files: results };
  },

  // 导入整个文件夹：目录选择器 → 递归收集白名单文件 → 按目录结构镜像导入到库。
  'contexts.pickAndUploadDir': async ({ targetDir } = {}, ctx) => {
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const res = parent
      ? await dialog.showOpenDialog(parent, { title: '导入文件夹', properties: ['openDirectory'] })
      : await dialog.showOpenDialog({ title: '导入文件夹', properties: ['openDirectory'] });
    assertCurrent();
    if (res.canceled || !res.filePaths?.length) return { canceled: true };
    const dirAbs = res.filePaths[0];
    const folderName = path.basename(dirAbs);
    const files = await contexts.collectImportableFilesFromDir(dirAbs);
    const results: Array<Record<string, unknown>> = [];
    for (const f of files) {
      assertCurrent();
      const target = _targetInDir(targetDir, `${folderName}/${f.rel}`);
      if (contexts.hasHiddenContextPathSegment(target)) {
        results.push({ ok: false, name: f.rel, target, reason: 'hidden' });
        continue;
      }
      try {
        const r = await contexts.importContextFileFromPath(target, f.abs, { assertCurrent });
        results.push({ name: f.rel, target, ...r });
      } catch (err) {
        results.push({ ok: false, name: f.rel, target, error: (err as Error)?.message || String(err) });
      }
    }
    return {
      folder: folderName,
      scanned: files.length,
      imported: results.filter((r) => r.ok).length,
      files: results,
    };
  },

  'contexts.mkdir': async ({ path }) => {
    return contexts.createContextDir(path || '');
  },

  'contexts.getLibMeta': async ({ name }, ctx) => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('invalid name');
    return { ok: true, ...contexts.getContextLibMeta(ctx.userId, name) };
  },
  'contexts.setLibMeta': async ({ name, description, cover }, ctx) => {
    if (typeof name !== 'string' || !name.trim()) throw new Error('invalid name');
    return contexts.setContextLibMeta(ctx.userId, name, {
      ...(typeof description === 'string' ? { description } : {}),
      ...(typeof cover === 'string' ? { cover } : {}),
    });
  },
  'contexts.rename': async ({ src, dst }) => {
    return contexts.renameContextEntry(src || '', dst || '');
  },

  'contexts.delete': async ({ path }, ctx) => {
    const target = path || '';
    if (!target.trim()) return contexts.deleteContextTargetForUser(ctx.userId, target);
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    await recycleBin.createAppRecycleBatchForCloudEntry(
      ctx.userId,
      `cloud/contexts/${target}`,
      'context',
    );
    assertCurrent();
    const result = contexts.deleteContextTargetForUser(ctx.userId, target);
    if (result.ok && result.deletedPaths.length) {
      const { recordRemovedContextFiles } = await import('../features/recall/source-removal');
      const sourceRemoval = await recordRemovedContextFiles(ctx.userId, result.deletedPaths);
      return { ...result, sourceRemoval };
    }
    return result;
  },

  // Read an image file's bytes for inline viewer display.
  'contexts.image': async ({ path }) => {
    return contexts.readContextImage(path || '');
  },

  // Render a .docx as HTML (via mammoth) for the inline preview pane.
  'contexts.docxHtml': async ({ path }) => {
    return contexts.readContextDocxHtml(path || '');
  },

  // Reveal a Library file in the OS file manager.
  'contexts.reveal': async ({ path }) => {
    return contexts.showContextFileInSystem(path || '');
  },

  // ── Library import compatibility layer ──
  // First migration step for the unified "Library" product surface. Produced
  // files import into the current project's file pool when the cid belongs to
  // a project; otherwise they import into the global contexts tree. Future
  // work will replace both backends with a single scope-aware library module.
  'library.importProduced': async (payload, ctx) => {
    return _importProducedToLibrary(payload, ctx);
  },

  'library.writeText': async (payload, ctx) => {
    return _writeTextToLibrary(payload, ctx);
  },

  /**
   * 把一段文本导出到**用户本机文件夹**（「另存到本地文件夹…」）。见 `_writeTextToLocal`。
   */
  'library.writeTextToLocal': async (payload, ctx) => {
    return _writeTextToLocal(payload, ctx);
  },

  // KB library summary：逐文档要点 + 一句话总结 + 脑图骨架。
  // 懒生成 + 库指纹缓存（features/kb_summary）；失败降级为文件清单。
  // dir=个人库；spaceId=空间库（共享知识库）。
  'kb.summary': async ({ dir, spaceId }, ctx) => {
    if (spaceId != null && (!safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId))) throw new Error('not_found');
    const res = await kbSummary.kbSummarize(ctx.userId, {
      dir: typeof dir === 'string' && dir ? dir : null,
      spaceId: typeof spaceId === 'string' && spaceId ? spaceId : null,
    }, {
      complete: async (opts) => {
        const r = await modelClient.chatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          // 单发无状态整理：不写/不复用持久 aside 会话——固定会话会累积历史，
          // 失败重试后下一次要先跑 ~30s 上下文压缩再请求（见 kb_summary 头注）。
          ephemeralSession: true,
          // kb_summary 超时到点会先 abort：透传信号真正中止上游请求、释放模型 turn 锁。
          ...(opts.signal ? { abortSignal: opts.signal } : {}),
          skillList: [],
          disableTools: true,
        });
        return { ok: r.ok, text: r.text, error: r.error };
      },
    });
    return res;
  },

  // KB multi-level mind map (本地化 notebooklm mind-map 协议)：层级 JSON 供可视化。
  // 三个作用域，优先级 text > doc > dir/space：
  //   text —— 基于对话回答文本生成；
  //   doc  —— 文档级脑图（根主题 = 这一份文档，一级分支 = 它的章节）；
  //   缺省 —— 基于整个知识库（目录 / 空间）的 ready 文档要点。
  'kb.mindmap': async ({ dir, spaceId, doc, docs, force, text }, ctx) => {
    if (spaceId != null && (!safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId))) throw new Error('not_found');
    if (docs != null && (!Array.isArray(docs) || !docs.length || docs.length > 10 ||
      docs.some((item: unknown) => typeof item !== 'string' || !item.trim()))) throw new Error('invalid docs');
    const res = await kbMindmap.kbMindmap(ctx.userId, {
      dir: typeof dir === 'string' && dir ? dir : null,
      spaceId: typeof spaceId === 'string' && spaceId ? spaceId : null,
      doc: typeof doc === 'string' && doc ? doc : null,
      docs,
      force: force === true,
      text: typeof text === 'string' && text ? text : null,
    }, {
      complete: async (opts) => {
        const r = await modelClient.chatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          // 单发无状态整理：不写/不复用持久 aside 会话——固定会话会累积历史，
          // 失败重试后下一次要先跑 ~30s 上下文压缩再请求（kb.summary/kb.mindmap 同款）。
          ephemeralSession: true,
          skillList: [],
          disableTools: true,
        });
        return { ok: r.ok, text: r.text, error: r.error };
      },
    });
    return res;
  },

  // KB quiz (知识库测验题)：与 kb.mindmap 同源（库内 ready 文档要点）+ 本地 LLM，
  // **不依赖 kb.summary** —— AI 解析卡上的「生成测验」不再要求"先解析"。
  // 支持 text 参数：基于对话回答文本出题；count 控制题量（1–20，默认 5）。
  'kb.quiz': async ({ dir, spaceId, force, text, count }, ctx) => {
    if (spaceId != null && (!safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId))) throw new Error('not_found');
    const res = await kbQuiz.kbQuiz(ctx.userId, {
      dir: typeof dir === 'string' && dir ? dir : null,
      spaceId: typeof spaceId === 'string' && spaceId ? spaceId : null,
      force: force === true,
      text: typeof text === 'string' && text ? text : null,
      count: Number.isFinite(Number(count)) ? Number(count) : undefined,
    }, {
      complete: async (opts) => {
        const r = await modelClient.chatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          // 单发无状态出题：不写/不复用持久会话（与 kb.summary/kb.mindmap 同款）
          ephemeralSession: true,
          skillList: [],
          disableTools: true,
        });
        return { ok: r.ok, text: r.text, error: r.error };
      },
    });
    return res;
  },

  // 测验「提示」两级：
  //   level 1（默认）—— 文档内线索，不给答案（单题小请求，30s 预算）；
  //   level 2        —— **材料片段**：直接从来源文档要点里挑与题干最相关的一段，
  //                     不打模型，因此离线/未配模型也能给，且是逐字原文。
  'kb.quiz.hint': async ({ question, answer, options, type, source, dir, spaceId, fingerprint, qid, level }, ctx) => {
    if (Number(level) === 2) {
      const snip = kbQuiz.kbQuizSnippet(ctx.userId, {
        question: typeof question === 'string' ? question : '',
        // 答案一起给：它是"材料里哪一段是依据"的最强信号（渲染层从题目带过来）
        answer: typeof answer === 'string' && answer ? answer : null,
        source: typeof source === 'string' && source ? source : null,
        dir: typeof dir === 'string' && dir ? dir : null,
        spaceId: typeof spaceId === 'string' && spaceId ? spaceId : null,
      });
      return { level: 2, snippet: snip.snippet, line: snip.line, covered: snip.ok, source: 'material', reason: snip.ok ? undefined : 'empty' };
    }
    const res = await kbQuiz.kbQuizHint(ctx.userId, {
      question: typeof question === 'string' ? question : '',
      options: Array.isArray(options) ? options.map((o: unknown) => String(o ?? '')) : [],
      type: typeof type === 'string' ? type : '',
      source: typeof source === 'string' && source ? source : null,
      dir: typeof dir === 'string' && dir ? dir : null,
      spaceId: typeof spaceId === 'string' && spaceId ? spaceId : null,
      fingerprint: typeof fingerprint === 'string' ? fingerprint : '',
      qid: Number.isFinite(Number(qid)) ? Number(qid) : 0,
    }, {
      complete: async (opts) => {
        const r = await modelClient.chatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          // 单发无状态：不写/不复用持久会话（与 kb.summary/kb.mindmap/kb.quiz 同款）
          ephemeralSession: true,
          skillList: [],
          disableTools: true,
        });
        return { ok: r.ok, text: r.text, error: r.error };
      },
    });
    return res;
  },

  // 测验导出 PDF（线下打印/发团队）：与脑图导出同一条 printToPDF 链路，只是 A4 版式。
  // 测验「导出 Markdown」：与导出 PDF 同一条通道——主进程弹保存对话框再写文件，
  // 渲染层据回执提示成功/失败/取消（不再用渲染层 Blob 下载：那条路失败是静默的）。
  'kb.quiz.exportMarkdown': async ({ text, title }) => {
    const source = typeof text === 'string' ? text : '';
    if (!source) return { ok: false };
    try {
      const base = String(title || 'quiz').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'quiz';
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出测验 Markdown',
        defaultPath: `${base}-${Date.now()}.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      const fs = await import('node:fs');
      fs.writeFileSync(filePath, source, 'utf-8');
      return { ok: true, filePath };
    } catch (err) {
      log.warn('kb quiz export markdown failed', { error: (err as Error)?.message || String(err) });
      return { ok: false };
    }
  },

  'kb.quiz.exportPdf': async ({ html, title }, ctx) => {
    const source = typeof html === 'string' && html ? html : '';
    if (!source) return { ok: false };
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(source));
      const data = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } });
      win.destroy();
      const base = String(title || 'quiz').replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 40) || 'quiz';
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出测验 PDF',
        defaultPath: `${base}-${Date.now()}.pdf`,
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      const fs = await import('node:fs');
      fs.writeFileSync(filePath, data);
      return { ok: true, filePath };
    } catch (err) {
      log.warn('kb quiz export pdf failed', { error: (err as Error)?.message || String(err) });
      return { ok: false };
    }
  },

  // 测验评分反馈（「优质内容 / 劣质内容」）：只写本机 JSONL 台账，不上报、不联网。
  'kb.quiz.feedback': async ({ fingerprint, qid, verdict, type, source, correct }, ctx) => {
    const res = kbQuizFeedback.appendQuizFeedback(ctx.userId, {
      fingerprint, qid, verdict, type, source, correct,
    });
    return { ok: res.ok };
  },

  // KB mind map 保存 / 列表 / 读取（用户数据目录 kb-mindmaps.json）。
  'kb.mathGraph.review.list': async (_payload, ctx) => {
    const { listMathGraphReview } = await import('../features/kb_agent/graph/math-graph-review-service');
    return { graph: await listMathGraphReview(ctx.userId, 'math-calculus') };
  },
  'kb.mathGraph.review.row': async ({ ownerType, ownerId, action }, ctx) => {
    if ((ownerType !== 'node' && ownerType !== 'edge') || !safeId(ownerId)
      || (action !== 'approved' && action !== 'rejected')) throw new Error('invalid graph review');
    const { reviewMathGraphRow } = await import('../features/kb_agent/graph/math-graph-review-service');
    return { review: await reviewMathGraphRow({
      userId: ctx.userId, domain: 'math-calculus', ownerType, ownerId, action, reviewer: `user:${ctx.userId}`,
    }) };
  },
  'kb.mathGraph.review.mergeNodes': async ({ sourceNodeId, targetNodeId }, ctx) => {
    if (!safeId(sourceNodeId) || !safeId(targetNodeId)) throw new Error('invalid graph node');
    const { mergeMathGraphNodes } = await import('../features/kb_agent/graph/math-graph-review-service');
    return { merged: await mergeMathGraphNodes({
      userId: ctx.userId, domain: 'math-calculus', sourceNodeId, targetNodeId, reviewer: `user:${ctx.userId}`,
    }) };
  },
  'kb.mathGraph.ontology.targets': async (_payload, ctx) => {
    const { listMathGraphSyncTargets } = await import('../features/kb_agent/graph/math-graph-ontology-sync');
    return { targets: listMathGraphSyncTargets(ctx.userId) };
  },
  'kb.mathGraph.ontology.sync': async ({ ontologyId }, ctx) => {
    if (!safeId(ontologyId)) throw new Error('invalid ontology id');
    const assertCurrent = captureSessionAccountGuard(ctx.userId);
    const { syncApprovedMathGraph } = await import('../features/kb_agent/graph/math-graph-ontology-sync');
    return syncApprovedMathGraph(ctx.userId, ontologyId, assertCurrent);
  },

  'kb.mindmap.save': async ({ key, root }, ctx) => {
    const k = typeof key === 'string' && key ? key : '';
    if (!k || !root || typeof root.label !== 'string') return { ok: false };
    kbMindmap.saveMindmap(k, root as never);
    return { ok: true, savedAt: kbMindmap.listMindmaps().find((m) => m.key === k)?.savedAt ?? Date.now() };
  },
  'kb.mindmap.list': async () => {
    return { ok: true, items: kbMindmap.listMindmaps() };
  },
  'kb.mindmap.load': async ({ key }, ctx) => {
    const root = kbMindmap.loadMindmap(typeof key === 'string' ? key : '');
    return { ok: root !== null, root };
  },
  // 删除一条存档（渲染层删除会话时清理其脑图快照用）。
  'kb.mindmap.delete': async ({ key }, ctx) => {
    const k = typeof key === 'string' && key ? key : '';
    if (!k) return { ok: false, deleted: false };
    const deleted = kbMindmap.deleteMindmap(k);
    return { ok: true, deleted };
  },

  // 脑图弹出独立窗口：新开一个无边框 BrowserWindow 展示 SVG，适合大屏深度查看
  'kb.mindmap.popout': async ({ html }) => {
    const source = typeof html === 'string' && html ? html : '';
    if (!source) return { ok: false, error: 'no html' };
    try {
      // 窗口显式居中：BrowserWindow 默认按系统给的默认位置摆放，不看用户的鼠标/主窗口在哪，
      // 实测会偏在屏幕一角。这里按"鼠标所在显示器"的工作区算中心点，多屏下也落在用户眼前。
      const width = 900;
      const height = 640;
      const display = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
      const area = display.workArea;
      const win = new BrowserWindow({
        width, height, minWidth: 480, minHeight: 320,
        x: Math.round(area.x + (area.width - width) / 2),
        y: Math.round(area.y + (area.height - height) / 2),
        center: true,
        show: false,
        title: '脑图',
        backgroundColor: '#ffffff',
        webPreferences: { sandbox: true },
      });
      await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(source));
      win.show();
      win.on('closed', () => { /* no-op */ });
      return { ok: true };
    } catch (err) {
      log.warn('mindmap popout failed', { error: (err as Error)?.message || String(err) });
      return { ok: false, error: 'popout failed' };
    }
  },

  // 脑图 PDF 导出：隐藏窗口渲染 HTML → printToPDF → 保存
  'kb.mindmap.exportPdf': async ({ html }, ctx) => {
    const source = typeof html === 'string' && html ? html : '';
    if (!source) return { ok: false };
    try {
      const win = new BrowserWindow({ show: false, webPreferences: { sandbox: true } });
      const dataUrl = 'data:text/html;charset=utf-8,' + encodeURIComponent(source);
      await win.loadURL(dataUrl);
      const data = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, margins: { marginType: 'default' } });
      win.destroy();
      const { canceled, filePath } = await dialog.showSaveDialog({
        title: '导出脑图 PDF',
        defaultPath: `mindmap-${Date.now()}.pdf`,
        filters: [{ name: 'PDF', extensions: ['pdf'] }],
      });
      if (canceled || !filePath) return { ok: false, canceled: true };
      const fs = await import('node:fs');
      fs.writeFileSync(filePath, data);
      return { ok: true, filePath };
    } catch (err) {
      console.error('[kb.mindmap.exportPdf] failed:', err);
      return { ok: false };
    }
  },

  // KB 分享到飞书：空间 → 飞书 wiki 公网链接。
  // 复制链接/管理面板共用；need_reauthorize → 渲染层引导用 FEISHU_SHARE_SCOPES 重新授权。
  'kb.share.toFeishu': async ({ spaceId, access, force } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId)) {
      return { ok: false, code: 'share_failed', error: 'invalid spaceId' };
    }
    const mode = access === 'tenant' || access === 'private' || access === 'anyone' ? access : 'anyone';
    return shareFeishu.pushSpaceToFeishu(ctx.userId, spaceId, { access: mode, force: force === true });
  },
  'kb.share.update': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { ok: false, code: 'share_failed', error: 'invalid spaceId' };
    return shareFeishu.pushSpaceToFeishu(ctx.userId, spaceId, { force: true });
  },
  'kb.share.revoke': async ({ spaceId, mode } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { ok: false, code: 'share_failed', error: 'invalid spaceId' };
    const revokeMode = mode === 'delete_space' ? 'delete_space' : 'close_link';
    return shareFeishu.revokeFeishuShare(ctx.userId, spaceId, revokeMode);
  },
  'kb.share.list': async (_payload, ctx) => ({ items: await shareFeishu.listFeishuShares(ctx.userId) }),
  'kb.share.get': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { state: null };
    return { state: await shareFeishu.getFeishuShare(ctx.userId, spaceId) };
  },
  // 分享应用配置（独立于消息机器人）：appId/appSecret 存本机，供分享 OAuth 使用。
  'kb.share.appConfig.set': async ({ appId, appSecret } = {}, ctx) => {
    const aid = typeof appId === 'string' ? appId.trim() : '';
    const secret = typeof appSecret === 'string' ? appSecret.trim() : '';
    if (!aid || !secret) return { ok: false, error: '请填写 App ID 与 App Secret' };
    await personalContextManager.setFeishuShareAppConfig(ctx.userId, { appId: aid, appSecret: secret });
    return { ok: true };
  },
  // 分享授权：用分享专用应用凭据（或回退机器人凭据）发起写权限 OAuth
  'kb.share.authorize': async (_payload, ctx) => {
    try {
      const result = await personalContextManager.beginShareAuthorize(ctx.userId);
      return { ok: true, ...result };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return { ok: false, error: message };
    }
  },

  // ── CogSeed 共享服务：发布到 cogseed-share 后端，权限弹窗设置真实生效 ──
  'kb.share.cogseed.publish': async ({ spaceId, force } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId) || !await spaces.spaceExists(ctx.userId, spaceId)) {
      return { ok: false, code: 'publish_failed', error: 'invalid spaceId' };
    }
    const sp = await spaces.getSpace(ctx.userId, spaceId);
    const joinMode = sp?.join_mode ?? 'direct';
    const memberPermission = sp?.member_permission ?? 'view_export';
    return shareCogseed.publishSpaceToCogseedShare(ctx.userId, spaceId, {
      name: sp?.name || spaceId,
      joinMode,
      memberPermission,
      description: sp?.description,
    }, { force: force === true });
  },
  'kb.share.cogseed.syncPolicy': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { ok: false, error: 'invalid spaceId' };
    const sp = await spaces.getSpace(ctx.userId, spaceId);
    if (!sp) return { ok: false, error: 'space not found' };
    return shareCogseed.syncCogseedPolicy(ctx.userId, spaceId, {
      joinMode: sp.join_mode ?? 'direct',
      memberPermission: sp.member_permission ?? 'view_export',
    });
  },
  'kb.share.cogseed.revoke': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { ok: false, error: 'invalid spaceId' };
    return shareCogseed.revokeCogseedShare(ctx.userId, spaceId);
  },
  'kb.share.cogseed.get': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { state: null };
    return { state: await shareCogseed.getCogseedShare(ctx.userId, spaceId) };
  },
  'kb.share.cogseed.config.set': async ({ baseUrl, apiKey } = {}, ctx) => {
    const url = typeof baseUrl === 'string' ? baseUrl.trim() : '';
    const key = typeof apiKey === 'string' ? apiKey.trim() : '';
    if (!url || !key) return { ok: false, error: '请填写服务地址与 API Key' };
    await shareCogseed.setCogseedShareConfig(ctx.userId, { baseUrl: url, apiKey: key });
    return { ok: true };
  },
  'kb.share.cogseed.members': async ({ spaceId } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId)) return { ok: false, error: 'invalid spaceId' };
    return shareCogseed.listCogseedMembers(ctx.userId, spaceId);
  },
  'kb.share.cogseed.review': async ({ spaceId, memberId, verdict } = {}, ctx) => {
    if (typeof spaceId !== 'string' || !safeId(spaceId) || !Number.isInteger(memberId)) return { ok: false, error: 'invalid params' };
    return shareCogseed.reviewCogseedMember(ctx.userId, spaceId, memberId as number, verdict === 'reject' ? 'reject' : 'approve');
  },

  // 打开知识库文件内容（点击文件查看）：个人库 relPath 或 空间库 spaceId+path。
  // 文本直读（md 渲染为 Markdown）；docx/xlsx/pptx 转排版化 HTML 预览；
  // pdf 走 kb-file:// 原生 PDFium iframe（排版不失真），此处只校验返回路径。
  'kb.openFile': async ({ spaceId, path: relPath, asText } = {}, ctx) => {
    const p = typeof relPath === 'string' ? relPath.trim() : '';
    if (!p) return { ok: false, error: 'missing path' };
    try {
      const resolvedKb = await resolveKbFileAbsPath(ctx.userId, spaceId, p);
      const abs = resolvedKb.abs;
      const display = p;
      const spaceRoot = resolvedKb.spaceRoot;
      // 空间库文件必须回传 spaceId：渲染层靠它拼 `kb-file://space/…`、切源码、
      // 以及"在系统中打开"的二次 IPC（缺了就会按个人库路由而找不到文件）。
      const spaceField = spaceRoot && typeof spaceId === 'string' ? { spaceId } : {};
      if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
        return { ok: false, error: 'file not found' };
      }
      const ext = path.extname(abs).toLowerCase();
      const name = path.basename(abs);
      // `.html/.htm` 从文本类里拿出来：**渲染页面**才是用户要的"原来的排版"
      // （渲染层仍提供"查看源码"切换，源码能力不丢）。
      const TEXT_EXTS = ['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log', '.py', '.ts', '.js', '.tsx', '.jsx', '.css', '.sql', '.sh', '.xml', '.toml', '.ini', '.conf', '.go', '.rs', '.java', '.c', '.cpp', '.rb', '.kt'];
      const HTML_EXTS = ['.html', '.htm'];
      const IMAGE_EXTS = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif'];
      const MEDIA_EXTS = ['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac', '.mp4', '.mov', '.webm', '.mkv', '.avi'];
      // html 的"查看源码"：显式要文本时按文本返回（渲染层渲染⇄源码切换用）。
      // 只能走这条 IPC——渲染进程 fetch('kb-file://…') 取不到（非 http 方案无 CORS 头）。
      if (HTML_EXTS.includes(ext) && asText === true) {
        const MAX_SRC = 2 * 1024 * 1024;
        const st = fs.statSync(abs);
        if (st.size > MAX_SRC) return { ok: false, error: 'too_large', size: st.size };
        let text = fs.readFileSync(abs, 'utf8');
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        return { ok: true, kind: 'text', name, path: display, content: text, ...spaceField };
      }
      // 渲染型文件：渲染层用 `kb-file://` 直接取字节（PDF 走 PDFium、图片走 <img>、
      // 音视频走 <video>/<audio>），排版与原生控件都保留，不再退化成纯文本。
      if (HTML_EXTS.includes(ext) || IMAGE_EXTS.includes(ext) || MEDIA_EXTS.includes(ext)) {
        const kind = HTML_EXTS.includes(ext) ? 'html' : (IMAGE_EXTS.includes(ext) ? 'image' : 'media');
        return {
          ok: true,
          kind,
          name,
          path: display,
          relPath: p,
          ...spaceField,
          ...(MEDIA_EXTS.includes(ext) && ['.mp3', '.m4a', '.wav', '.aac', '.ogg', '.flac'].includes(ext) ? { audio: true } : {}),
        };
      }
      if (TEXT_EXTS.includes(ext)) {
        const MAX = 2 * 1024 * 1024;
        const st = fs.statSync(abs);
        if (st.size > MAX) return { ok: false, error: 'too_large', size: st.size };
        let text = fs.readFileSync(abs, 'utf8');
        if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
        // .md/.markdown 渲染为 Markdown（阅读视图），其余文本纯文本展示
        const kind = (ext === '.md' || ext === '.markdown') ? 'markdown' : 'text';
        return { ok: true, kind, name, path: display, content: text, ...spaceField };
      }
      const officeKind = officePreviewKindForExt(ext);
      if (officeKind) {
        // docx / xlsx / pptx → 排版化 HTML 预览（与 produced.officePreviewHtml 同链）
        const st = fs.statSync(abs);
        const MAX_OFFICE = 50 * 1024 * 1024;
        if (st.size > MAX_OFFICE) return { ok: false, error: 'too_large', size: st.size };
        const cacheKey = `${abs}:${st.size}:${st.mtimeMs}:kb:${_officePreviewEngineStamp()}`;
        const cached = _officePreviewCacheGet(cacheKey);
        if (cached) {
          return {
            ok: true,
            kind: 'office',
            officeKind: cached.kind,
            name,
            path: display,
            html: cached.html,
            ...(cached.renderedBy ? { renderedBy: cached.renderedBy } : {}),
            ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
            ...(cached.slideCount !== undefined ? { slideCount: cached.slideCount } : {}),
            ...(cached.renderedPages !== undefined ? { renderedPages: cached.renderedPages } : {}),
            ...spaceField,
          };
        }
        try {
          const preview = await buildOfficePreview({ absPath: abs, kind: officeKind, title: name });
          _officePreviewCachePut(cacheKey, preview);
          return {
            ok: true,
            kind: 'office',
            officeKind,
            name,
            path: display,
            html: preview.html,
            renderedBy: preview.renderedBy,
            ...(preview.fallbackReason ? { fallbackReason: preview.fallbackReason } : {}),
            ...(preview.slideCount !== undefined ? { slideCount: preview.slideCount } : {}),
        ...(preview.renderedPages !== undefined ? { renderedPages: preview.renderedPages } : {}),
            ...spaceField,
          };
        } catch (err) {
          return { ok: false, error: String((err as Error).message || 'preview failed'), name };
        }
      }
      if (ext === '.pdf') {
        // 原生 PDFium iframe 渲染（排版 100% 保持）；渲染层用 kb-file:// 构造 src。
        // 帧内工具栏 = 缩放/翻页/下载/打印，都是 PDFium 原生的，不需要我们自造。
        return {
          ok: true,
          kind: 'pdf',
          name,
          path: display,
          relPath: p,
          ...spaceField,
        };
      }
      return { ok: false, error: `暂不支持预览 ${ext} 格式`, kind: 'unsupported', name };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      // contexts.resolveContextFileAbsPath 对缺失文件抛 "not found: <rel>"（ENOENT）
      const error = code === 'ENOENT' || msg.includes('not found:') ? 'file not found' : msg;
      return { ok: false, error };
    }
  },

  // 用系统默认应用打开知识库文件。查看器只做只读预览（PDF 走 PDFium 的
  // 缩放/翻页/下载/打印），批注编辑、旧版/嵌入对象 Office 文件这类"要动原生
  // 应用"的场景由这里兜底——同一个防穿越解析入口，不额外放开路径。
  'kb.openExternal': async ({ spaceId, path: relPath } = {}, ctx) => {
    const p = typeof relPath === 'string' ? relPath.trim() : '';
    if (!p) return { ok: false, error: 'missing path' };
    try {
      const resolvedKb = await resolveKbFileAbsPath(ctx.userId, spaceId, p);
      if (!fs.existsSync(resolvedKb.abs) || !fs.statSync(resolvedKb.abs).isFile()) {
        return { ok: false, error: 'file not found' };
      }
      const err = await shell.openPath(resolvedKb.abs);
      if (err) return { ok: false, error: err };
      return { ok: true };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: code === 'ENOENT' || msg.includes('not found:') ? 'file not found' : msg };
    }
  },

  // 将知识库中的产物复制到用户选择的本机位置。路径解析沿用 kb.openFile，
  // 因此个人库和共享库都经过同一套越界校验，不把绝对路径暴露给渲染层。
  'kb.download': async ({ spaceId, path: relPath, fileName } = {}, ctx) => {
    const p = typeof relPath === 'string' ? relPath.trim() : '';
    if (!p) return { ok: false, error: 'missing path' };
    try {
      const resolvedKb = await resolveKbFileAbsPath(ctx.userId, spaceId, p);
      if (!fs.existsSync(resolvedKb.abs) || !fs.statSync(resolvedKb.abs).isFile()) {
        return { ok: false, error: 'file not found' };
      }
      const name = path.basename(String(fileName || resolvedKb.abs));
      const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
      const options = {
        title: '下载知识库产物',
        defaultPath: path.join(app.getPath('downloads'), name),
      };
      const result = parent
        ? await dialog.showSaveDialog(parent, options)
        : await dialog.showSaveDialog(options);
      if (result.canceled || !result.filePath) return { ok: true, canceled: true };
      await fs.promises.copyFile(resolvedKb.abs, result.filePath);
      return { ok: true, canceled: false, filePath: result.filePath };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: code === 'ENOENT' || msg.includes('not found:') ? 'file not found' : msg };
    }
  },

  // 网页链接抓取导入：fetch URL → 提取标题+正文 → 存为 Markdown 到当前库（个人/共享）。
  'kb.importWebUrl': async ({ dir, spaceId, url } = {}, ctx) => {
    const u = String(url || '').trim();
    if (!/^https?:\/\//i.test(u)) return { ok: false, error: '请输入有效的 http/https 链接' };
    let resp: Response;
    try {
      resp = await fetch(u, {
        redirect: 'follow',
        signal: AbortSignal.timeout(15000),
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
          'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      });
    } catch (err) {
      return { ok: false, error: '抓取失败：' + ((err as Error)?.message || String(err)) };
    }
    if (!resp.ok) return { ok: false, error: '抓取失败：HTTP ' + resp.status };
    const html = await resp.text();
    const title = (html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1]
      ?.replace(/<[^>]+>/g, '').trim() || new URL(u).hostname || u;
    const text = html
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
      .replace(/\s+/g, ' ').trim().slice(0, 30000);
    const safeTitle = String(title).replace(/[\\/:*?"<>|]/g, '_').slice(0, 50) || '网页';
    const fileName = `网页-${safeTitle}-${Date.now()}.md`;
    const content = `# ${title}\n\n> 来源：${u}\n\n${text || '（网页无正文内容）'}\n`;
    try {
      if (spaceId) {
        if (!safeId(spaceId)) return { ok: false, error: 'invalid spaceId' };
        const created = await spaceFiles.createSpaceTextFile(ctx.userId, spaceId, fileName);
        if (!created.ok) return { ok: false, error: (created as { error?: string }).error || 'create failed' };
        const updated = await spaceFiles.updateSpaceTextFile(ctx.userId, spaceId, fileName, content);
        if (!updated.ok) return { ok: false, error: (updated as { error?: string }).error || 'write failed' };
      } else {
        const base = typeof dir === 'string' && dir ? String(dir).replace(/^\/+|\/+$/g, '') : '';
        const res = contexts.writeContextFileForUser(ctx.userId, base ? `${base}/${fileName}` : fileName, content);
        if (!res.ok) return { ok: false, error: (res as { error?: string }).error };
      }
      return { ok: true, fileName };
    } catch (err) {
      return { ok: false, error: '写入失败：' + ((err as Error)?.message || String(err)) };
    }
  },

  // 个人知识库迁移：把源库（from）的全部内容复制进目标库（to），随后由 kb.reconcile 重建索引。
  'kb.migrateLib': async ({ from, to } = {}, ctx) => {
    const f = String(from || '').trim();
    const t = String(to || '').trim();
    if (!f || !t || f === t) return { ok: false, error: '源库与目标库不能相同' };
    const root = userContextsDir(ctx.userId);
    const src = path.join(root, f);
    const dst = path.join(root, t);
    if (!fs.existsSync(src) || !fs.statSync(src).isDirectory()) return { ok: false, error: '源知识库不存在' };
    if (!fs.existsSync(dst) || !fs.statSync(dst).isDirectory()) return { ok: false, error: '目标知识库不存在' };
    try {
      fs.cpSync(src, dst, { recursive: true, force: true });
      return { ok: true };
    } catch (err) {
      return { ok: false, error: '迁移失败：' + ((err as Error)?.message || String(err)) };
    }
  },

  // ── Knowledge base (vector store) ──
  // Snapshot of what's in `kb_files`: status summary + per-file rows.
  // Renderer subscribes to the `kb.events` stream (below) for incremental
  // updates; this endpoint is the initial-load / full-refresh fetch.
  'kb.status': async (_payload, ctx) => {
    const summary = kbVector.statusSummary(ctx.userId);
    const files = kbVector.listFiles(ctx.userId).map((r) => ({
      path: r.rel_path,
      kind: r.kind,
      status: r.status,
      chunks: r.chunks,
      bytes: r.bytes,
      mtime: r.mtime,
      error: r.error || undefined,
    }));
    return { summary, files };
  },

  // ── Knowledge Base Discover (catalog + subscriptions + source overview) ──
  'kb.discover.list': async (_payload, ctx) => kbDiscovery.listDiscoverView(ctx.userId),
  'kb.discover.subscription.set': async ({ itemId, saved } = {}, ctx) => {
    if (typeof itemId !== 'string' || typeof saved !== 'boolean') {
      return { ok: false, error: 'invalid discovery subscription request' };
    }
    return kbDiscovery.setDiscoverSubscription(ctx.userId, itemId, saved);
  },
  'kb.discover.package.import': async ({ packageId } = {}, ctx) => {
    if (typeof packageId !== 'string') return { ok: false, imported: 0, updated: 0, skipped: 0, error: 'invalid package id' };
    return kbDiscovery.importOfficialPackage(ctx.userId, packageId);
  },
  'kb.discover.feishu.config.set': async ({ appId, appSecret } = {}, ctx) => {
    await (await import('../features/kb_discovery_feishu')).setFeishuDiscoverApp(ctx.userId, { appId, appSecret });
    return { ok: true };
  },
  'kb.discover.feishu.authorize': async (_payload, ctx) => {
    const result = await (await import('../features/kb_discovery_feishu')).beginFeishuDiscoverAuthorize(ctx.userId);
    return { ok: true, redirectUri: result.redirectUri, status: result.status };
  },
  'kb.discover.feishu.documents.list': async (_payload, ctx) => {
    const items = await (await import('../features/kb_discovery_feishu')).listFeishuWikiDocuments(ctx.userId);
    return { ok: true, items };
  },
  'kb.discover.feishu.documents.import': async ({ documentIds } = {}, ctx) => {
    if (!Array.isArray(documentIds) || documentIds.some((id) => typeof id !== 'string')) return { ok: false, imported: 0, skipped: 0, alreadyImported: 0, empty: 0, items: [], error: 'invalid document selection' };
    return (await import('../features/kb_discovery_feishu')).importFeishuWikiDocuments(ctx.userId, documentIds);
  },
  'kb.discover.feishu.documents.sync': async (_payload, ctx) => (
    (await import('../features/kb_discovery_feishu')).syncImportedFeishuWikiDocuments(ctx.userId)
  ),
  'kb.discover.feishu.disconnect': async (_payload, ctx) => (
    (await import('../features/kb_discovery_feishu')).disconnectFeishuDiscover(ctx.userId)
  ),
  'kb.discover.feishu.remove': async (_payload, ctx) => (
    (await import('../features/kb_discovery_feishu')).removeFeishuDiscoverSource(ctx.userId)
  ),

  // Force a disk-vs-db reconcile pass. Useful after users drop files into
  // contexts/ via Finder, or when vector.db is swapped out by sync and the
  // UI wants to catch up without restarting the app.
  'kb.reconcile': async (_payload, ctx) => {
    const r = await kbIndexer.reconcile(ctx.userId);
    return { result: r };
  },

  // Re-enqueue a single file (typically the UI's "reprocess" button after
  // a failed extraction).
  'kb.reprocess': async ({ path }, ctx) => {
    if (typeof path !== 'string' || !path) throw new Error('path required');
    kbIndexer.enqueue(ctx.userId, path, 'upsert');
    return { ok: true, path };
  },

  // ── Global search (knowledge base + chat history) ──
  'search.global': async ({ query, limit, scope, projectId }, ctx) => {
    return search.searchAll(ctx.userId, query || '', {
      limit: typeof limit === 'number' ? limit : 30,
      scope: scope || 'all',
      ...(typeof projectId === 'string' && safeId(projectId) ? { projectId } : {}),
    });
  },

  // ── UI language & locale tables (renderer i18n) ──
  'config.getLanguage': async () => ({ language: appConfig.getLanguage() }),
  'config.setLanguage': async ({ language }) => {
    if (!isLang(language)) throw new Error(`unsupported language: ${String(language)}`);
    const next = appConfig.setLanguage(language);
    markPreferencesDirty();
    return { language: next };
  },
  'config.getUiLanguage': async () => ({ uiLanguage: appConfig.getUiLanguage() }),
  'config.setUiLanguage': async ({ uiLanguage }) => {
    if (!isUiLang(uiLanguage)) throw new Error(`unsupported UI language: ${String(uiLanguage)}`);
    const next = appConfig.setUiLanguage(uiLanguage);
    markPreferencesDirty();
    return { uiLanguage: next };
  },
  'config.getLocales': async () => ({ tables: getRendererTables() }),

  // Avatar catalog (icons + colors + commander default) — single source of
  // truth lives in src/main/data/avatars.json. The renderer fetches once at
  // startup, then uses its local cache.
  'avatars.getCatalog': async () => ({ catalog: avatars.getCatalog() }),

  // Commander display/profile catalog. Static localized content lives in
  // src/main/data/commander.json; mutable state (avatar, memory, stats) is
  // stored separately.
  'commander.getProfile': async () => ({ profile: commanderProfile.getProfile() }),
  'commander.runtimeStats.get': async (_payload, ctx) => ({
    runtime_stats: await commanderRuntimeStats.readCommanderRuntimeStats(ctx.userId),
  }),

  // Commander avatar preference (cloud-synced). avatar = { icon, color };
  // tokens are validated against the catalog allow-list. When absent the
  // renderer falls back to the commander default (crown + gold).
  'prefs.getCommanderAvatar': async () => ({ avatar: appConfig.getCommanderAvatar() }),
  'prefs.setCommanderAvatar': async ({ icon, color }) => {
    const avatar = appConfig.setCommanderAvatar({ icon, color });
    markPreferencesDirty();
    return { avatar };
  },

  // 关闭窗口时最小化到托盘（后台运行）。行为判定在
  // src/main/features/background_run.ts；这里只做入参校验 + 转发。
  // A2A 设置（FR-33）：服务端权威在 consent_records（H-11/H-12），本机只是缓存。
  // 配了 Hub 就以服务端为准（缺记录＝没关过，与 Hub 同口径）；没配 Hub 才用本机偏好。
  'prefs.getA2A': async () => {
    // 服务端权威按当前身份的正常会话读取（T2.2）；未登录时读不到，走本机偏好。
    const uid = _activeUserIdForPicker();
    const remote = uid ? await contactsHub.hubGetConsents(uid).catch(() => null) : null;
    if (remote) {
      // 缺记录＝没开过（默认关，与 Hub 的 consentGranted 同口径）。
      const discoverable = contactsHub.consentState(remote, contactsHub.A2A_CONSENT_SCOPES.discoverable);
      const assistantQuestions = contactsHub.consentState(remote, contactsHub.A2A_CONSENT_SCOPES.assistantQuestions);
      appConfig.setContactsDiscoverable(discoverable);
      appConfig.setContactsAssistantQuestions(assistantQuestions);
      return { discoverable, assistantQuestions, source: 'hub' };
    }
    return {
      discoverable: appConfig.getContactsDiscoverable(),
      assistantQuestions: appConfig.getContactsAssistantQuestions(),
      source: 'local',
    };
  },
  'prefs.setA2A': async ({ key, enabled }: { key?: string; enabled?: boolean }) => {
    const scope = key === 'discoverable'
      ? contactsHub.A2A_CONSENT_SCOPES.discoverable
      : key === 'assistantQuestions'
        ? contactsHub.A2A_CONSENT_SCOPES.assistantQuestions
        : '';
    if (!scope) return { ok: false, error: 'unknown a2a setting' };
    const uid = _activeUserIdForPicker();
    if (uid && contactsHub.hubConfigured(uid)) {
      // 服务端没接受就不改本机缓存：开关显示必须和真正生效的授权一致。
      const synced = await contactsHub.hubSetConsent(uid, scope, !!enabled);
      if (!synced) return { ok: false, error: 'consent_sync_failed' };
    }
    const applied = key === 'discoverable'
      ? appConfig.setContactsDiscoverable(!!enabled)
      : appConfig.setContactsAssistantQuestions(!!enabled);
    return { ok: true, enabled: applied };
  },
  'prefs.getCloseToTray': async () => ({
    enabled: appConfig.getCloseToTrayEnabled(),
  }),
  'prefs.setCloseToTray': async ({ enabled }) => {
    // 这个偏好落在可同步的 per-uid 配置里，畸形 payload 绝不能把它悄悄改成
    // false——OFF 意味着点 X 直接退出，可能打断正在跑的长任务。按分层规则入参
    // 校验留在 ipc/，因此对非布尔值直接抛错：路由会包成 { ok: false }，渲染层
    // 据此把开关回滚到原状态。
    if (typeof enabled !== 'boolean') throw new Error('invalid enabled');
    return { enabled: appConfig.setCloseToTrayEnabled(enabled) };
  },

  // Thinking strength (reasoning effort) for chat model calls.
  'prefs.getThinkingLevel': async () => ({ level: appConfig.getThinkingLevel() }),
  'prefs.setThinkingLevel': async ({ level }) => ({ level: appConfig.setThinkingLevel(level) }),
  // Per-model thinking strength: the explicit tier belongs to the model
  // it was chosen for, so switching models falls back to Auto by construction.
  'prefs.getModelThinkingLevels': async () => {
    const stored = appConfig.readPreferences().model_thinking_levels;
    return { levels: stored && typeof stored === 'object' ? { ...stored } : {} };
  },
  'prefs.setModelThinkingLevel': async ({ provider, model, level }) => ({
    level: appConfig.setModelThinkingLevel(provider, model, level),
  }),

  // First-run onboarding marker (machine-local, NOT cloud-synced — stored
  // under WS_ROOT/onboarding-state.json, shared across uids). The renderer's
  // boot.js checks `completed` after restoring the last view and lifts the
  // four-step walkthrough overlay only when it is false; the last step calls
  // setOnboarding to persist true so it never re-appears on this device.
  'prefs.getOnboarding': async () => ({
    completed: onboardingState.getOnboardingCompleted(),
  }),
  'prefs.setOnboarding': async ({ completed }: { completed?: unknown } = {}) => ({
    completed: onboardingState.setOnboardingCompleted(completed !== false),
  }),

  // Interactive-tour completion marker — PER-ACCOUNT (unlike onboarding,
  // which is machine-wide): stored under <uid>/local/config/tour-state.json,
  // so switching accounts does not re-trap a user who already finished or
  // skipped the tour on this device.
  'prefs.getTourCompleted': async (_payload, ctx) => ({
    completed: tourState.getTourCompleted(ctx.userId),
  }),
  'prefs.setTourCompleted': async (_payload, ctx) => ({
    completed: tourState.setTourCompleted(ctx.userId),
  }),

  // ── Commander CLI fallback (no API-key model configured) ──
  'prefs.getCliFallback': async (_payload, ctx) => ({
    cli: cliFallback.getCliFallback(ctx.userId),
    noticeShown: cliFallback.cliFallbackNoticeShown(ctx.userId),
  }),
  'prefs.setCliFallback': async ({ cli }: { cli?: unknown } = {}) => {
    const uid = _activeUserIdForPicker();
    if (!uid) throw new Error('no active user');
    return { cli: cliFallback.setCliFallback(uid, typeof cli === 'string' ? cli : '') };
  },
  'prefs.markCliFallbackNoticeShown': async (_payload, ctx) => {
    cliFallback.markCliFallbackNoticeShown(ctx.userId);
    return { ok: true };
  },

  // Whether ANY usable API-key model is configured (sync, cheap). The
  // renderer uses this before every commander send to decide whether to
  // fall back to the signed-in CLI agent.
  'model.hasConfigured': async (_args, ctx) => auth.hasConfiguredModelForUser(ctx.userId),
  'chat.executionCapability': async () => chatExecutionCapability.getChatExecutionCapability(),

  // ── Cognition extraction from sessions (onboarding) ──
  // Runs through a locally-detected CLI Agent (already authenticated on
  // the user's machine), so onboarding needs no API key. We prefer
  // `claude` when available, else fall back to the first available CLI.
  'cognition.extractFromSession': async ({ sessionFilePath }: { sessionFilePath?: unknown } = {}, ctx) => {
    if (typeof sessionFilePath !== 'string') throw new Error('session file path is required');
    const entries = await detectAll();
    const available = entries.filter(e => e.available);
    const chosen = available.find(e => e.type === 'claude') ?? available[0];
    if (!chosen) {
      throw new Error('未检测到可用的本地 CLI Agent。请先安装并登录 Claude Code 等 Agent 后重试。');
    }
    const { candidates, diagnostic } = await cognitionExtraction.extractCognitionsFromSession({
      sessionFilePath,
      uid: ctx.userId,
      cli: chosen.type,
    });
    return { ok: true, candidates, diagnostic, cli: chosen.type };
  },

  // ── Auth / model config (settings page) ──
  'auth.listProviders': async (_args, ctx) => auth.listProvidersForUser(ctx.userId),
  'auth.listModels': async ({ provider }, ctx) => auth.listModelsForUser(ctx.userId, provider),
  'auth.addApiKey': async ({ provider, apiKey, label, baseUrl, maxOutputTokens }, ctx) => auth.addApiKeyForUser(ctx.userId, provider, apiKey, label, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(maxOutputTokens !== undefined && maxOutputTokens !== null ? { maxOutputTokens } : {}),
  }),
  // Legacy alias; renderer migrated to auth.addApiKey.
  'auth.saveApiKey': async ({ provider, apiKey, label, baseUrl, maxOutputTokens }, ctx) => auth.addApiKeyForUser(ctx.userId, provider, apiKey, label, {
    ...(baseUrl ? { baseUrl } : {}),
    ...(maxOutputTokens !== undefined && maxOutputTokens !== null ? { maxOutputTokens } : {}),
  }),
  'auth.renameProfile': async ({ profileId, label }, ctx) => auth.renameProfileForUser(ctx.userId, profileId, label),
  'auth.removeCredential': async ({ profileId }, ctx) => auth.removeCredentialForUser(ctx.userId, profileId),
  'auth.testConnection': async ({ provider, model, profileId }, ctx) => auth.testConnectionForUser(ctx.userId, provider, model, profileId),
  'auth.getConfig': async (_args, ctx) => auth.getConfigForUser(ctx.userId),
  'auth.hasConfiguredModel': async (_args, ctx) => auth.hasConfiguredModelForUser(ctx.userId),
  'auth.getProfilesStoreStatus': async (_args, ctx) => auth.getProfilesStoreStatusForUser(ctx.userId),
  'auth.resetProfilesStoreAfterDecryptFailure': async (_args, ctx) => auth.resetProfilesStoreAfterDecryptFailureForUser(ctx.userId),
  // OAuth flow — startOAuth kicks off a background login; renderer polls
  // via pollOAuthFlow, feeds prompt answers via submitOAuthInput.
  'auth.startOAuth':       async ({ provider, label }, ctx) => auth.startOAuth(ctx.userId, provider, label),
  'auth.pollOAuthFlow':    async ({ flowId }, ctx) => auth.pollOAuthFlow(ctx.userId, flowId),
  'auth.submitOAuthInput': async ({ flowId, value }, ctx) => auth.submitOAuthInput(ctx.userId, flowId, value),
  'auth.cancelOAuthFlow':  async ({ flowId }, ctx) => auth.cancelOAuthFlow(ctx.userId, flowId),
  // Open a URL in the user's default browser (OAuth flow uses this so the
  // consent page renders where the user is already logged in).
  'auth.openExternal':     async ({ url }) => auth.openExternalUrl(url),
  // Priority list (entries) — ordered (provider, model, profile) tuples.
  'auth.listEntries':     async ({ includeUnavailable } = {}, ctx) => {
    if (includeUnavailable !== undefined && typeof includeUnavailable !== 'boolean') {
      throw new Error('includeUnavailable must be boolean');
    }
    return auth.listEntriesForUser(ctx.userId, { includeUnavailable: includeUnavailable === true });
  },
  'auth.addEntry':        async ({ provider, model, profileId }, ctx) => auth.addEntryForUser(ctx.userId, { provider, model, profileId }),
  'auth.removeEntry':     async ({ entryId }, ctx) => auth.removeEntryForUser(ctx.userId, entryId),
  'auth.reorderEntries':  async ({ orderedIds }, ctx) => auth.reorderEntriesForUser(ctx.userId, orderedIds || []),
  'auth.updateEntryModel':async ({ entryId, model }, ctx) => auth.updateEntryModelForUser(ctx.userId, entryId, model),
  'auth.revealApiKey':   async ({ profileId }, ctx) => auth.revealApiKeyForUser(ctx.userId, profileId),
  'auth.updateApiKey':   async ({ profileId, apiKey }, ctx) => auth.updateApiKeyForUser(ctx.userId, profileId, apiKey),

  // ── Unified model authorization workflow ──
  'modelAuthorizations.list': async (_args, ctx) =>
    auth.listAuthorizationSummaries(ctx.userId),
  'modelAuthorizations.prepareCcSwitch': async ({ externalId }, ctx) =>
    modelAuthorizationDiscovery.prepareCcSwitchAuthorization(
      ctx.userId,
      boundedText(externalId, 'externalId', 160),
    ),
  'modelAuthorizations.discover': async (args, ctx) => {
    const kind = boundedText(args?.kind, 'kind', 40);
    if (kind === 'builtin') {
      return modelAuthorizationDiscovery.discoverAuthorizationModels(ctx.userId, {
        kind,
        providerId: boundedText(args.providerId, 'providerId', 120),
      });
    }
    if (kind === 'ccswitch_draft') {
      return modelAuthorizationDiscovery.discoverAuthorizationModels(ctx.userId, {
        kind,
        draftId: boundedText(args.draftId, 'draftId', 120),
      });
    }
    if (kind === 'custom_api_key') {
      const protocol = boundedText(args.protocol, 'protocol', 20);
      if (protocol !== 'openai' && protocol !== 'openai-responses' && protocol !== 'anthropic' && protocol !== 'gemini') throw new Error('invalid protocol');
      return modelAuthorizationDiscovery.discoverAuthorizationModels(ctx.userId, {
        kind,
        protocol,
        baseUrl: boundedText(args.baseUrl, 'baseUrl', 500),
        apiKey: boundedText(args.apiKey, 'apiKey', 20_000),
      });
    }
    throw new Error('invalid discovery kind');
  },
  'modelAuthorizations.testDraft': async (args, ctx) => {
    const kind = boundedText(args?.kind, 'kind', 40);
    const model = boundedText(args?.model, 'model', 200);
    if (kind === 'ccswitch_draft') {
      return modelAuthorizationDiscovery.testPreparedAuthorizationDraft(ctx.userId, {
        kind,
        draftId: boundedText(args.draftId, 'draftId', 120),
        model,
      });
    }
    if (kind === 'oauth') {
      return modelAuthorizationDiscovery.testPreparedAuthorizationDraft(ctx.userId, {
        kind,
        providerId: boundedText(args.providerId, 'providerId', 120),
        profileId: boundedText(args.profileId, 'profileId', 180),
        model,
      });
    }
    if (kind === 'builtin_api_key') {
      return modelAuthorizationDiscovery.testPreparedAuthorizationDraft(ctx.userId, {
        kind,
        providerId: boundedText(args.providerId, 'providerId', 120),
        apiKey: boundedText(args.apiKey, 'apiKey', 20_000),
        baseUrl: boundedText(args.baseUrl, 'baseUrl', 500, false) || undefined,
        model,
      });
    }
    if (kind === 'custom_api_key') {
      const protocol = boundedText(args.protocol, 'protocol', 20);
      if (protocol !== 'openai' && protocol !== 'openai-responses' && protocol !== 'anthropic' && protocol !== 'gemini') throw new Error('invalid protocol');
      return modelAuthorizationDiscovery.testPreparedAuthorizationDraft(ctx.userId, {
        kind,
        protocol,
        baseUrl: boundedText(args.baseUrl, 'baseUrl', 500),
        apiKey: boundedText(args.apiKey, 'apiKey', 20_000),
        model,
      });
    }
    throw new Error('invalid test draft kind');
  },
  'modelAuthorizations.complete': async (args, ctx) => {
    const selectedModels = boundedModelIds(args?.selectedModels);
    const defaultModel = boundedText(args?.defaultModel, 'defaultModel', 200);
    const requestId = boundedText(args?.requestId, 'requestId', 120);
    if (args?.source === 'ccswitch') {
      return modelAuthorizationDiscovery.completePreparedCcSwitchAuthorization(ctx.userId, {
        draftId: boundedText(args.draftId, 'draftId', 120), requestId, selectedModels, defaultModel,
      });
    }
    if (args?.providerKind === 'builtin' && args?.authType === 'oauth') {
      return auth.completeAuthorization(ctx.userId, {
        requestId, selectedModels, defaultModel,
        authType: 'oauth', source: 'manual', providerKind: 'builtin',
        providerId: boundedText(args.providerId, 'providerId', 120),
        profileId: boundedText(args.profileId, 'profileId', 180),
      });
    }
    if (args?.providerKind === 'builtin' && args?.authType === 'api_key') {
      return auth.completeAuthorization(ctx.userId, {
        requestId, selectedModels, defaultModel,
        authType: 'api_key', source: 'manual', providerKind: 'builtin',
        providerId: boundedText(args.providerId, 'providerId', 120),
        label: boundedText(args.label, 'label', 40, false) || undefined,
        apiKey: boundedText(args.apiKey, 'apiKey', 20_000),
        baseUrl: boundedText(args.baseUrl, 'baseUrl', 500, false) || undefined,
      });
    }
    if (args?.providerKind === 'custom' && args?.authType === 'api_key') {
      const protocol = boundedText(args?.customProvider?.protocol, 'protocol', 20);
      if (protocol !== 'openai' && protocol !== 'openai-responses' && protocol !== 'anthropic' && protocol !== 'gemini') throw new Error('invalid protocol');
      return auth.completeAuthorization(ctx.userId, {
        requestId, selectedModels, defaultModel,
        authType: 'api_key', source: 'manual', providerKind: 'custom',
        customProvider: {
          id: boundedText(args.customProvider.id, 'id', 120, false) || undefined,
          name: boundedText(args.customProvider.name, 'name', 60),
          protocol,
          baseUrl: boundedText(args.customProvider.baseUrl, 'baseUrl', 500),
          apiKey: boundedText(args.customProvider.apiKey, 'apiKey', 20_000),
        },
      });
    }
    throw new Error('invalid authorization completion');
  },
  'modelAuthorizations.removeModel': async ({ authorizationId, entryId }, ctx) =>
    auth.removeAuthorizationModel(
      ctx.userId,
      boundedText(authorizationId, 'authorizationId', 180),
      boundedText(entryId, 'entryId', 180),
    ),
  'modelAuthorizations.remove': async ({ authorizationId }, ctx) =>
    auth.removeAuthorization(ctx.userId, boundedText(authorizationId, 'authorizationId', 180)),

  // ── Unified custom model providers ──
  'customProviders.list': async (_args, ctx) => ({
    protocols: customProviders.listCustomProviderProtocols(),
    providers: customProviders.listCustomProviders(ctx.userId).map((provider) => ({
      id: provider.id,
      name: provider.name,
      protocol: provider.protocol,
      baseUrl: provider.baseUrl,
      enabled: provider.enabled,
      notes: provider.notes,
      websiteUrl: provider.websiteUrl,
      needsKey: !!provider.needsKey,
      needsModelMapping: !!provider.needsModelMapping,
      models: provider.models || [],
      source: provider.source,
      externalId: provider.externalId,
      createdAt: provider.createdAt,
      updatedAt: provider.updatedAt,
      apiKeyMasked: auth.maskKey(provider.apiKey),
    })),
  }),
  'customProviders.add': async (args, ctx) => customProviders.addCustomProvider(ctx.userId, args || {}),
  'customProviders.update': async ({ id, ...updates }, ctx) => {
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    return customProviders.updateCustomProvider(ctx.userId, id, updates);
  },
  'customProviders.remove': async ({ id }, ctx) => {
    if (typeof id !== 'string' || !id) throw new Error('invalid id');
    return customProviders.removeCustomProvider(ctx.userId, id);
  },
  'customProviders.setEnabled': async (args, ctx) => {
    const id = boundedText(args?.id, 'id', 120);
    if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be boolean');
    return customProviders.setCustomProviderEnabled(ctx.userId, id, args.enabled);
  },
  // ── 内置预设的本地覆盖（设置页「预设详情」）──
  // 窗口/输出的用户级覆盖：只改本机生效值（运行时预算 + 模型下拉），不动预设。
  'modelOverrides.list': async (args, ctx) => {
    const provider = boundedText(args?.provider, 'provider', 120);
    const presetModels = curatedModelsFor(provider);
    return {
      ok: true,
      provider,
      models: modelOverrides.describeModelAbilityOverrides(ctx.userId, provider, presetModels),
      caps: {
        contextWindow: modelOverrides.MAX_OVERRIDE_CONTEXT_WINDOW,
        maxTokens: modelOverrides.MAX_OVERRIDE_OUTPUT_TOKENS,
      },
    };
  },
  'modelOverrides.set': async (args, ctx) => {
    const provider = boundedText(args?.provider, 'provider', 120);
    const model = boundedText(args?.model, 'model', 200);
    const presetModels = curatedModelsFor(provider);
    const presetEntry = presetModels.find((entry) => entry.id === model);
    const preset = {
      ...(typeof presetEntry?.contextWindow === 'number' ? { contextWindow: presetEntry.contextWindow } : {}),
      ...(typeof presetEntry?.maxTokens === 'number' ? { maxTokens: presetEntry.maxTokens } : {}),
    };
    const toPatch = (value: unknown, max: number): number | null | undefined => {
      if (value === undefined) return undefined;
      if (value === null) return null;
      if (!Number.isSafeInteger(value) || (value as number) <= 0 || (value as number) > max) {
        throw new Error('override value must be a positive safe integer within range');
      }
      return value as number;
    };
    return modelOverrides.setModelOverride(
      ctx.userId,
      provider,
      model,
      {
        contextWindow: toPatch(args?.contextWindow, modelOverrides.MAX_OVERRIDE_CONTEXT_WINDOW),
        maxTokens: toPatch(args?.maxTokens, modelOverrides.MAX_OVERRIDE_OUTPUT_TOKENS),
      },
      {
        ...(typeof preset.contextWindow === 'number' ? { contextWindow: preset.contextWindow } : {}),
        ...(typeof preset.maxTokens === 'number' ? { maxTokens: preset.maxTokens } : {}),
      },
    );
  },
  'modelOverrides.clear': async (args, ctx) => modelOverrides.clearModelOverride(
    ctx.userId,
    boundedText(args?.provider, 'provider', 120),
    boundedText(args?.model, 'model', 200),
  ),
  'customProviders.model.add': async (args, ctx) => customProviders.addCustomProviderModel(
    ctx.userId,
    boundedText(args?.providerId, 'providerId', 120),
    boundedCustomProviderModel(args.model, 'model'),
  ),
  'customProviders.model.update': async (args, ctx) => customProviders.updateCustomProviderModel(
    ctx.userId,
    boundedText(args?.providerId, 'providerId', 120),
    boundedText(args?.modelId, 'modelId', 200),
    boundedCustomProviderModel(args.model, 'model'),
  ),
  // 模型级开关：关闭 = 选择器隐藏 + 阻止新绑定 + 已绑定条目跳过兜底；
  // 配置与绑定都保留，随时可拨回。
  'customProviders.model.setEnabled': async (args, ctx) => {
    if (typeof args?.enabled !== 'boolean') throw new Error('enabled must be boolean');
    return customProviders.setCustomProviderModelEnabled(
      ctx.userId,
      boundedText(args?.providerId, 'providerId', 120),
      boundedText(args?.modelId, 'modelId', 200),
      args.enabled,
    );
  },
  'customProviders.model.remove': async (args, ctx) => customProviders.removeCustomProviderModel(
    ctx.userId,
    boundedText(args?.providerId, 'providerId', 120),
    boundedText(args?.modelId, 'modelId', 200),
  ),
  'customProviders.model.test': async (args, ctx) => customProviders.testCustomProviderModel(
    ctx.userId,
    boundedText(args?.providerId, 'providerId', 120),
    boundedText(args?.modelId, 'modelId', 200),
  ),
  // 远端模型发现（统一执行入口配套）：调服务自己的 list-models 端点，
  // 只读不落库——渲染层展示列表，用户勾选后经 model.add 导入。
  'customProviders.fetchModels': async (args, ctx) => customProviders.fetchCustomProviderModels(
    ctx.userId,
    boundedText(args?.providerId, 'providerId', 120),
  ),
  'customProviders.ccswitch.probe': async () => {
    const probe = probeCcSwitch();
    return { available: probe.available, reason: probe.reason };
  },
  'customProviders.ccswitch.preview': async (_args, ctx) => {
    const preview = await customProviders.previewCcSwitchImport(ctx.userId);
    if (!preview.ok) return preview;
    return {
      ok: true,
      items: preview.items.map((item) => ({
        externalId: item.externalId,
        // Agent this credential belongs to — the CC Switch externalId is
        // `${appType}:${id}`, so the prefix (up to the first ':') is the
        // originating agent. appType values contain no ':', so this is exact.
        appType: item.externalId.slice(0, item.externalId.indexOf(':')) || item.externalId,
        name: item.name,
        protocol: item.protocol,
        baseUrl: item.baseUrl,
        notes: item.notes,
        websiteUrl: item.websiteUrl,
        models: item.models || [],
        modelsProbe: item.modelsProbe !== false,
        needsKey: !!item.needsKey,
        apiKeyMasked: auth.maskKey(item.apiKey),
      })),
      unsupported: preview.skipped.filter((item) => item.reason !== 'official').map((item) => ({
        externalId: item.externalId,
        name: item.name,
        appType: item.appType,
        reason: item.reason,
      })),
    };
  },
  'customProviders.ccswitch.sync': async ({ externalIds, modelsByExternalId, baseUrlsByExternalId, abilitiesByExternalId } = {}, ctx) => {
    const selected = Array.isArray(externalIds)
      ? externalIds.filter((id): id is string => typeof id === 'string' && !!id)
      : undefined;
    const models = modelsByExternalId && typeof modelsByExternalId === 'object' && !Array.isArray(modelsByExternalId)
      ? modelsByExternalId
      : undefined;
    const bases = baseUrlsByExternalId && typeof baseUrlsByExternalId === 'object' && !Array.isArray(baseUrlsByExternalId)
      ? baseUrlsByExternalId
      : undefined;
    // Probed per-model abilities (sparse; aggregator endpoints only).
    // Validate one level deep: { [externalId]: { [modelId]: { contextWindow?, vision? } } }.
    let abilities: Record<string, Record<string, { contextWindow?: number; vision?: boolean }>> | undefined;
    if (abilitiesByExternalId && typeof abilitiesByExternalId === 'object' && !Array.isArray(abilitiesByExternalId)) {
      for (const [extId, map] of Object.entries(abilitiesByExternalId)) {
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
        const clean: Record<string, { contextWindow?: number; vision?: boolean }> = {};
        for (const [modelId, raw] of Object.entries(map)) {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
          const a: { contextWindow?: number; vision?: boolean } = {};
          const w = (raw as Record<string, unknown>).contextWindow;
          if (typeof w === 'number' && Number.isSafeInteger(w) && w > 0) a.contextWindow = w;
          const v = (raw as Record<string, unknown>).vision;
          if (typeof v === 'boolean') a.vision = v;
          if (a.contextWindow !== undefined || a.vision !== undefined) clean[modelId] = a;
        }
        if (Object.keys(clean).length) (abilities || (abilities = {}))[extId] = clean;
      }
    }
    return customProviders.syncFromCcSwitch(ctx.userId, selected, undefined, models, bases, undefined, abilities);
  },
  'customProviders.storeActiveCliConfig': async ({ cli } = {}, ctx) => {
    if (typeof cli !== 'string' || !cli) {
      return { ok: false, error: 'invalid_cli' };
    }

    const { readActiveCliConfig, readCliModelEndpoint } = await import('../features/local_agents/active_config.js');
    const config = readActiveCliConfig(cli as LocalCliType);

    if (!config) {
      return { ok: false, error: 'no_active_config' };
    }

    // 账号（OAuth）登录没有可存储的 API Key：OAuth token 不能当 API key 直连
    // 上游端点，存下去只会得到一个"配置存在但调用失败"的假配置。拒绝存储，
    // UI 端（引导下拉）也会对 OAuth 隐藏「连接并存储 API」选项。
    if (config.mode === 'oauth') {
      return { ok: false, error: 'oauth_login_no_api_key' };
    }

    // Check if this active config is already stored (avoid duplicates)
    const externalId = `${cli}:active`;
    const existing = customProviders.listCustomProviders(ctx.userId);
    const existingProvider = existing.find((p) => p.externalId === externalId);

    // Primary/fallback rule for "连接并存储 API": the FIRST stored active-CLI
    // config becomes the commander's primary chat entry; later ones are
    // appended as fallbacks (chat dispatch walks entries in order, so a
    // failed primary is retried on the next). `:active` configs already
    // present mean this is not the first one.
    const position: 'front' | 'back' =
      existing.some((p) => p.externalId && p.externalId.endsWith(':active')) ? 'back' : 'front';

    // Map CLI type to protocol
    const protocolMap: Record<string, 'anthropic' | 'openai' | 'gemini'> = {
      claude: 'anthropic',
      codex: 'openai',
      opencode: 'anthropic', // OpenCode supports multiple, default to anthropic
      hermes: 'anthropic',
      workbuddy: 'anthropic',
    };

    const protocol = protocolMap[cli] || 'anthropic';
    const name = `${cli.charAt(0).toUpperCase() + cli.slice(1)} (当前使用)`;

    // 隐层适配：baseUrl 优先取 CLI 自己配置里的真实端点（codex 读
    // config.toml 的 base_url、claude 读 settings.json、opencode 读 auth.json），
    // 而不是猜测官方端点——这样直连的用户存的就是直连地址，走本地代理的
    // 用户存的就是代理地址（与其 CLI 自身行为一致）。都没有才回退协议默认。
    let endpointBaseUrl = '';
    try {
      const endpoint = readCliModelEndpoint(cli as LocalCliType);
      if (endpoint && endpoint.baseUrl) endpointBaseUrl = endpoint.baseUrl;
    } catch {
      /* fall through */
    }
    const baseUrl = endpointBaseUrl || config.baseUrl || (protocol === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');

    // Default model to bind as the chat entry. It MUST be present in the
    // provider's `models` list — otherwise `auth.addEntry`'s
    // isCustomProviderModelAllowed check rejects the bind, the entry silently
    // fails (only a warn log), and the stored API never shows up in settings'
    // 已配置 nor becomes usable for chat, while the connect toast still says
    // "已存储当前正在使用的 API". anthropic mirrors the historical
    // claude-sonnet-4-6 bind; openai uses codex's default (models.ts).
    const DEFAULT_MODEL_BY_PROTOCOL: Record<string, string> = {
      anthropic: 'claude-sonnet-4-6',
      openai: 'gpt-5.6-sol', // codex default (local_agents/models.ts)
    };
    const defaultModel = DEFAULT_MODEL_BY_PROTOCOL[protocol] || '';
    const models = defaultModel ? [defaultModel] : [];

    let providerId: string;

    if (existingProvider) {
      // Update existing provider (also back-fills `models` for providers
      // created before the models fix, so the entry bind below succeeds).
      const updateResult = customProviders.updateCustomProvider(ctx.userId, existingProvider.id, {
        name,
        protocol,
        baseUrl,
        apiKey: config.apiKey,
        models,
      });
      if (!updateResult.ok) return updateResult;
      providerId = existingProvider.id;
      log.info('active CLI config updated', { cli, providerId, mode: config.mode });
    } else {
      // Add new provider (front for the first stored active-CLI config, so
      // it becomes the primary; back for later ones = fallback).
      const addResult = customProviders.addCustomProvider(ctx.userId, {
        name,
        protocol,
        baseUrl,
        apiKey: config.apiKey,
        models,
        source: 'manual', // Use 'manual' as source since custom_providers doesn't recognize 'active_cli'
        externalId,
      }, position);
      if (!addResult.ok) return addResult;
      providerId = addResult.id;
      log.info('active CLI config stored', { cli, providerId, mode: config.mode, position });
    }

    // Bind a chat entry when we have a default model for this protocol —
    // anthropic AND openai (codex). The entry is what makes the stored API
    // appear in settings 已配置 and be selectable for chat.
    if (defaultModel) {
      try {
        await auth.addEntry({
          provider: `cp:${providerId}`,
          model: defaultModel,
          profileId: `cp:${providerId}`,
          position,
        });
      } catch (err) {
        log.warn('active cli auto-bind entry failed', { provider: providerId, error: (err as Error).message });
      }
    }

    return { ok: true, providerId, mode: config.mode };
  },

  // ── Commander backend binding (settings page) ──
  'settings.getCommanderBackend': async () => commanderBackend.getCommanderBackendView(),
  'settings.setCommanderBackend': async ({ settings }) => ({
    settings: commanderBackend.setCommanderBackendSettings(settings),
  }),

  // ── Image-generation API key (independent from chat entries) ──
  // `list` strips raw apiKey and replaces it with `apiKeyMasked` so
  // renderer never sees the full key (parity with chat entries' `profileMasked`).
  'imageAuth.list':     async () => ({
    ok: true,
    profiles: imageAuth.listImageProfiles().map((p) => ({
      id: p.id, provider: p.provider, label: p.label, createdAt: p.createdAt,
      apiKeyMasked: auth.maskKey(p.apiKey),
    })),
  }),
  'imageAuth.add':      async ({ provider, apiKey, label }) => imageAuth.addImageProfile({ provider, apiKey, label }),
  'imageAuth.remove':   async ({ id }) => imageAuth.removeImageProfile(id),
  'imageAuth.reorder':  async ({ orderedIds }) => imageAuth.reorderImageProfiles(orderedIds || []),
  'imageAuth.test':     async ({ id }) => imageAuth.testImageProfile(id),

  // ── Search-tool API key (overrides built-in keyless web_search) ──
  'searchAuth.list':    async () => ({
    ok: true,
    profiles: searchAuth.listSearchProfiles().map((p) => ({
      id: p.id, provider: p.provider, label: p.label, createdAt: p.createdAt,
      extras: p.extras, apiKeyMasked: auth.maskKey(p.apiKey),
    })),
  }),
  'searchAuth.add':     async ({ provider, apiKey, label, extras }) => searchAuth.addSearchProfile({ provider, apiKey, label, extras }),
  'searchAuth.remove':  async ({ id }) => searchAuth.removeSearchProfile(id),
  'searchAuth.reorder': async ({ orderedIds }) => searchAuth.reorderSearchProfiles(orderedIds || []),
  'searchAuth.test':    async ({ id }) => searchAuth.testSearchProfile(id),

  // ── Local-exec permission (gates bash / write_file / *_to_pdf tools) ──
  // Flat state object returned as handler result so the renderer receives
  // `{ ok: true, granted, grantedAt?, revokedAt? }` — settings.js reads
  // those fields directly off the response.
  'permissions.getLocalExec':    async () => permissions.getLocalExecState(),
  'permissions.grantLocalExec':  async () => permissions.grantLocalExec(),
  'permissions.revokeLocalExec': async () => permissions.revokeLocalExec(),
  // Three-mode setter (off / risk_prompt / allow_all). Returns the new state
  // in the same shape as getLocalExec so settings.js can read it back.
  'permissions.setLocalExecMode': async ({ mode }: { mode?: unknown }) => {
    let normalized: 'workspace_approval' | 'all_files_approval' | 'all_files_auto';
    if (mode === 'workspace_approval' || mode === 'all_files_approval' || mode === 'all_files_auto') {
      normalized = mode;
    } else if (mode === 'off') {
      normalized = 'workspace_approval';
    } else if (mode === 'risk_prompt') {
      normalized = 'all_files_approval';
    } else if (mode === 'allow_all') {
      normalized = 'all_files_auto';
    } else {
      throw new Error('invalid mode');
    }
    return permissions.setLocalExecMode(normalized);
  },

  // Renderer answers an opaque, main-owned action approval request. It never
  // receives or returns the execution payload itself, preventing UI-side
  // widening or substitution of the approved action.
  [actionApprovalRespondContract.channel]: async (payload, ctx) => {
    const request = actionApprovalRespondContract.request.safeParse(payload);
    const { request_id, decision } = (request.success ? request.data : payload) as Record<string, unknown>;
    if (typeof request_id !== 'string' || !request_id) throw new Error('invalid approval request id');
    if (decision !== 'approve' && decision !== 'deny') throw new Error('invalid approval decision');
    const result = await actionApproval.respondActionApproval(ctx.userId, request_id, decision);
    return actionApprovalRespondContract.result.parse(result);
  },

  // ── User-granted folder access ─────────────────────────────────────────
  // Extra directories the file/bash tools may touch beyond workspace +
  // attachments. Grant goes through a native folder picker; the feature
  // enforces the deny-list (credential/system dirs) + realpath.
  'grantedRoots.list': async (_payload: unknown, ctx: { userId: string }) => {
    const granted = await import('../features/granted_roots');
    return { roots: granted.listGrantedRoots(ctx.userId) };
  },
  'grantedRoots.add': async (_payload: unknown, ctx: { userId: string }) => {
    const selected = await userWorkspace.selectDirectory();
    if (!selected) return { ok: false as const, cancelled: true };
    const granted = await import('../features/granted_roots');
    try {
      const row = granted.grantRoot(ctx.userId, selected);
      return { ok: true as const, root: row };
    } catch (err) {
      const code = err instanceof granted.GrantedRootError ? err.code : 'E_UNKNOWN';
      return { ok: false as const, error: code };
    }
  },
  'grantedRoots.remove': async (payload: { path?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.path !== 'string') throw new Error('invalid path');
    const granted = await import('../features/granted_roots');
    return { ok: true as const, removed: granted.revokeRoot(ctx.userId, payload.path) };
  },

  // ── External packages management (UI is read + manage only) ────────────
  // Install stays on the commander/CLI path (it needs the clone + dependency
  // consent flow). The registry's single-writer is bin/cogseed-pkg.cjs.
  'packages.list': async (_payload: unknown, ctx: { userId: string }) => {
    const pkgs = await import('../features/packages');
    return { ok: true as const, packages: pkgs.listPackagesForUi(ctx.userId) };
  },
  'packages.action': async (payload: { command?: unknown; name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.command !== 'string' || typeof payload?.name !== 'string') {
      throw new Error('invalid command/name');
    }
    const pkgs = await import('../features/packages');
    const result = await pkgs.runPackageCommand(ctx.userId, payload.command, payload.name);
    // Skill listing reflects enable/disable + remove immediately.
    try { (await import('../model/core-agent/skill-registry')).invalidateSkills(); } catch { /* runner not loaded */ }
    return result;
  },
  // UI-initiated install: the renderer already showed the exact command in a
  // confirm modal (the UI's version of the CLI consent face). Deps consent
  // stays off; the CLI path remains the only way to consent dependencies.
  'packages.install': async (payload: { source?: unknown; name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.source !== 'string' || typeof payload?.name !== 'string') {
      throw new Error('invalid source/name');
    }
    const pkgs = await import('../features/packages');
    const result = await pkgs.runPackageInstall(ctx.userId, { source: payload.source, name: payload.name });
    try { (await import('../model/core-agent/skill-registry')).invalidateSkills(); } catch { /* runner not loaded */ }
    return result;
  },
  // ── Plugin-provided UI ─────────────────────────────────────────────────
  // The iframe-hosted plugin page talks to the renderer via postMessage; the
  // renderer forwards through these handlers. Only allowlisted methods exist
  // (see features/plugin_ui.ts); api keys are injected main-side and never
  // returned to the renderer.
  // Read-only EduSeed account / identity / capability catalog for the plugin page.
  'edu.capabilities': async (_payload: unknown, ctx: { userId: string }) => {
    const { fetchEduCapabilities } = await import('../features/edu_account/capabilities');
    return fetchEduCapabilities(ctx.userId);
  },
  'packages.ui.info': async (payload: { name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    const ui = await import('../features/plugin_ui');
    const info = await ui.pluginUiInfo(ctx.userId, payload.name);
    const { createLogger } = await import('../logger');
    createLogger('plugin-ui-info').info('packages.ui.info served', {
      package_name: payload.name,
      ok: info.ok,
      skill_count: info.info?.skills?.length ?? -1,
      error: (info as { error?: string }).error ?? undefined,
    });
    return info.ok ? { ok: true as const, info: info.info } : info;
  },
  'packages.ui.invoke': async (payload: { name?: unknown; method?: unknown; params?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string' || typeof payload?.method !== 'string') {
      throw new Error('invalid name/method');
    }
    const ui = await import('../features/plugin_ui');
    return ui.dispatchPluginUiInvoke(ctx.userId, payload.name, payload.method, payload.params);
  },
  'packages.ui.clear-legacy-config': async (payload: { name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    const ui = await import('../features/plugin_ui');
    return ui.clearPluginLegacyConfig(ctx.userId, payload.name);
  },
  'packages.ui.save-config': async (payload: { name?: unknown; config?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    const ui = await import('../features/plugin_ui');
    return ui.savePluginRuntimeConfig(ctx.userId, payload.name, payload.config);
  },
  // ── Plugin platform authorization (module A) ────────────────────────────
  // Replaces the pasted-API-key onboarding with "log in, then authorize".
  // The renderer only ever sees masked state; tokens live in main and are
  // injected into the plugin child process at command time.
  'packages.auth.status': async (payload: { name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    const flow = await import('../features/plugin_oauth_flow');
    const ui = await import('../features/plugin_ui');
    const config = ui.readPluginRuntimeConfig(ctx.userId, payload.name);
    return flow.getPluginAuthStatus(ctx.userId, payload.name, {
      apiKey: config.api_key,
      serverUrl: config.server_url,
    });
  },
  'packages.auth.start': async (payload: { name?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    const flow = await import('../features/plugin_oauth_flow');
    const ui = await import('../features/plugin_ui');
    const packages = await import('../features/packages');
    // 只允许给**已安装**的包发起授权：否则会写下一个永远不会被回调匹配到的
    // 待处理流程（用户看到"去浏览器确认"，却永远回不来）。
    const installed = packages.readPackagesRegistry(ctx.userId).packages.some((p) => p.name === payload.name);
    if (!installed) return { ok: false, error: 'PACKAGE_NOT_INSTALLED', message: '插件未安装，无法发起授权' };
    const config = ui.readPluginRuntimeConfig(ctx.userId, payload.name);
    // OAuth validates this candidate against the Main-owned platform configuration.
    const serverUrl = config.server_url;
    const start = () => flow.startPluginAuthorization(ctx.userId, payload.name as string, { serverUrl });
    const started = payload.name === 'eduseed-course-client'
      ? await (await import('../features/eduseed_bot_lifecycle')).withEduSeedAuthorizationStart(ctx.userId, start)
      : await start();
    if (started.ok === false || !started.authorizeUrl) return started;
    // Opening the browser is the shell's job, not the flow module's — that
    // keeps the flow fully testable offline. `shell.openExternal` runs here.
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const { shell } = require('electron') as typeof import('electron');
      await shell.openExternal(started.authorizeUrl);
    } catch {
      return { ok: false, error: 'OPEN_BROWSER_FAILED', message: '无法打开浏览器，请重试。' };
    }
    // Never return the URL to the renderer: it carries `hub_token`, and the
    // renderer is the least trusted surface in the app.
    return { ok: true };
  },
  'packages.auth.disconnect': async (payload: { name?: unknown; revokeAll?: unknown }, ctx: { userId: string }) => {
    if (typeof payload?.name !== 'string') throw new Error('invalid name');
    if (payload.name === 'eduseed-course-client') {
      return (await import('../features/eduseed_bot_lifecycle')).disconnectEduSeedBot(ctx.userId);
    }
    const flow = await import('../features/plugin_oauth_flow');
    return flow.disconnectPluginAuthorization(ctx.userId, payload.name, { revokeAll: payload.revokeAll === true });
  },
  'packages.auth.callback': async (payload: { url?: unknown }, ctx: { userId: string }) => {
    // Test/dev affordance: lets a harness feed a callback URL without OS deep
    // links. Validation inside the flow is identical to the real path.
    if (typeof payload?.url !== 'string') throw new Error('invalid url');
    const flow = await import('../features/plugin_oauth_flow');
    return flow.handlePluginAuthorizeCallbackUrl(payload.url, { uid: ctx.userId });
  },
  // Open-tier skills (external packages + global folders) for the read-only
  // "From packages & global folders" group in the skills panel. External and
  // global are listed independently (no cross-tier display-name dedupe) so a
  // skill present in BOTH an installed package and a global folder shows under
  // each provenance. Disabled ids are NOT filtered here — the panel renders the
  // toggle state itself. (enable/disable is keyed by id, so a same-id skill in
  // both tiers shares one toggle state.)
  // 「我的技能」顶部的全局技能文件夹总开关（~/.claude、~/.codex 等）。只读写偏好；写后使技能缓存失效，
  // 下次列技能 / 构建 runner 时按新值扫描。不改任何文件夹里的文件。
  'skills.getGlobalRootsEnabled': async () => ({ enabled: appConfig.getGlobalSkillRootsEnabled() }),
  'skills.setGlobalRootsEnabled': async (payload: { enabled?: unknown }) => {
    if (typeof payload?.enabled !== 'boolean') throw new Error('enabled must be boolean');
    const enabled = appConfig.setGlobalSkillRootsEnabled(payload.enabled);
    try { (await import('../model/core-agent/skill-registry')).invalidateSkills(); } catch { /* runner not loaded */ }
    return { ok: true as const, enabled };
  },
  'skills.listOpen': async (_payload: unknown, ctx: { userId: string }) => {
    const reg = await import('../model/core-agent/skill-registry');
    const componentEnabled = await import('../features/component_enabled');
    const disabled = componentEnabled.readDisabledSets(ctx.userId).skills;
    const { external, global } = await reg.listOpenSkillsByTier(ctx.userId);
    const rows = [...external, ...global].map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      source: r.source,
      enabled: r.package_name ? r.package_enabled !== false : !disabled.has(r.id),
      ...(r.package_name ? { package_name: r.package_name } : {}),
      ...(r.package_kind ? { package_kind: r.package_kind } : {}),
      ...(typeof r.package_enabled === 'boolean' ? { package_enabled: r.package_enabled } : {}),
    }));
    return { ok: true as const, skills: rows };
  },

  'delete_file.pending': async ({ cids }: { cids: string[] }, ctx) => ({
    cards: pendingDeletions(ctx.userId, Array.isArray(cids) ? cids : []),
  }),
  'delete_file.respond': async ({ confirm_id, confirm_ids, granted }: {
    confirm_id?: string; confirm_ids?: string[]; granted: boolean;
  }, ctx) => {
    const tokens = confirm_ids ?? [confirm_id];
    if (!Array.isArray(tokens) || !tokens.every((id): id is string => typeof id === 'string' && !!id)
      || typeof granted !== 'boolean') return { ok: false };
    return submitDeletion(ctx.userId, tokens, granted);
  },
  'delete_file.visible': async ({ confirm_id }: { confirm_id: string }, ctx) => ({
    ok: markDeleteConfirmationVisible(ctx.userId, confirm_id),
  }),

  // ── 转写纠错：高危候选确认卡片 ────────────────────────────────────────
  // 卡片由 `transcript_glossary_apply` 工具发出（广播
  // `transcript_glossary.confirmation_required`），用户在卡片上勾选后回到这里。
  // 这里只落"用户勾了哪些 entryRef"，不碰正文——正文与应用的唯一入口仍是那个工具，
  // 所以渲染层无法绕过 `pendingTotal` 那道闸（见 glossary-confirm.ts 的不变量）。
  'transcript_glossary.pending': async ({ cid }: { cid: string }, ctx) => {
    const { listPendingGlossaryConfirmations } = await import('../features/transcript-confirmation');
    return { confirmations: listPendingGlossaryConfirmations(ctx.userId, String(cid || '')) };
  },
  'transcript_glossary.confirm': async ({ confirm_id, accepted, accept_all }: {
    confirm_id: string; accepted?: string[]; accept_all?: boolean;
  }, ctx) => {
    const { submitGlossaryConfirmation } = await import('../features/transcript-confirmation');
    return submitGlossaryConfirmation(ctx.userId, String(confirm_id || ''),
      Array.isArray(accepted) ? accepted.map(String) : [], accept_all === true);
  },

  // 渲染层回执：卡片**确实挂载到可见容器**后才允许调用。工具会短暂等待这个回执，
  // 以便如实告诉模型"卡片已经给用户看了"还是"没显示出来，改用文字问"。
  'transcript_glossary.visible': async ({ confirm_id }: { confirm_id: string }, ctx) => {
    const ok = markGlossaryConfirmationVisible(String(confirm_id || ''), ctx.userId);
    return { ok };
  },

  // Renderer-side logs — forwarded here so all logging ends up in the
  // same daily file (with a `renderer/<module>` scope). Payload matches
  // `logFromRenderer` in main/logger.ts: { level, module, message, data }.
  'log.record': async (payload) => {
    logFromRenderer(payload || {});
    return {};
  },

  // ── User workspace (working directory) ──
  // Workspace handlers accept an optional scope hint:
  //   `{ cid }`        → main resolves cid → conv.project_id → scope
  //   `{ projectId }`  → renderer-supplied scope (commander tab project chip,
  //                      where there's no cid yet)
  //   neither          → default scope
  // When both are passed, cid takes precedence (it's the authoritative source
  // — conv.project_id is the truth). Project membership is frozen at conv
  // create time, so `cid → projectId` is a stable mapping.
  'workspace.get': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    return { path: userWorkspace.getWorkspacePath(ctx.userId, projectId) };
  },
  'workspace.getInfo': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    return userWorkspace.getWorkspaceInfo(ctx.userId, projectId);
  },
  'workspace.set': async (payload, ctx) => {
    const target = payload?.path;
    if (!target || typeof target !== 'string') throw new Error('missing path');
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = userWorkspace.setWorkspacePath(ctx.userId, target, projectId);
    if (!result.ok) return { ok: false, error: (result as any).error };
    return { path: result.path };
  },
  'workspace.reset': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = userWorkspace.resetWorkspacePath(ctx.userId, projectId);
    return { path: result.path };
  },
  'workspace.selectDirectory': async () => {
    const selected = await userWorkspace.selectDirectory();
    return { path: selected };
  },
  'workspace.openPath': async (payload, ctx) => {
    const projectId = await _resolveWorkspaceScope(ctx.userId, payload);
    const result = await userWorkspace.openWorkspaceInFileManager(ctx.userId, projectId);
    if (!result.ok) throw new Error((result as { ok: false; error: string }).error);
    return { path: result.path };
  },

  // Open the OS file manager focused on a single file (Finder on macOS,
  // Explorer on Windows, default file manager on Linux). The path must sit
  // inside the active user's file scope, or be an exact produced-file path
  // already recorded on the current conversation.
  // Open a produced/attached file with the OS default application. The path
  // must be a conversation-recorded file (produced[] / attachment) or inside
  // the user's file sandbox — same gate as revealPath, but opens instead of
  // revealing in the file manager.
  'workspace.openFile': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error('file not found'); }
    if (st.isDirectory()) {
      throw new Error('path is a directory');
    }
    source.assertCurrent();
    const openErr = await shell.openPath(norm);
    source.assertCurrent();
    if (openErr) throw new Error(openErr);
    return { path: norm };
  },

  'workspace.revealPath': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error('file not found'); }
    source.assertCurrent();
    if (st.isDirectory()) {
      const openErr = await shell.openPath(norm);
      if (openErr) throw new Error(openErr);
    } else {
      shell.showItemInFolder(norm);
    }
    source.assertCurrent();
    return { path: norm };
  },

  // Open one validated output with the OS default application. This is the
  // fallback for files that exist but cannot be previewed safely in-app.
  'workspace.openFileExternal': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { throw new Error('file not found'); }
    if (!st.isFile()) throw new Error('path is not a file');
    source.assertCurrent();
    const openErr = await shell.openPath(norm);
    source.assertCurrent();
    if (openErr) throw new Error(openErr);
    return { ok: true, path: norm };
  },

  // Resolve file names / paths an agent cited in its reply (bare names, or
  // shortened to `.../<dir>/<file>`) so the renderer links only real files.
  // Read-only and batched per message: every hit passes the same sandbox as
  // statPath; misses map to null instead of throwing.
  'workspace.resolvePathHints': async (payload, ctx) => {
    const raw: unknown[] = Array.isArray(payload?.hints) ? payload.hints : [];
    const hints = [...new Set(raw
      .filter((h): h is string => typeof h === 'string')
      .map((h) => h.trim())
      .filter(Boolean))].slice(0, MAX_PATH_HINTS_PER_CALL);
    const results: Record<string, string | null> = {};
    if (!hints.length) return { results };
    const cid = typeof payload?.cid === 'string' && safeId(payload.cid) ? payload.cid : '';
    const bases = await _ipcFileSandboxAllowedRoots(ctx.userId, payload);
    const recordedPaths: string[] = [];
    if (cid) {
      try {
        const state = await readGroupChatState(ctx.userId, cid);
        if (state.workspace_dir && bases[0]) bases.unshift(path.join(bases[0], state.workspace_dir));
      } catch { /* conversation dir is a convenience base only */ }
      try {
        const messages = await chats.getMessages(ctx.userId, cid, 2000);
        for (const msg of messages as any[]) {
          for (const p of Array.isArray(msg?.produced) ? msg.produced : []) {
            if (typeof p === 'string' && p) recordedPaths.push(p);
          }
        }
      } catch { /* recorded paths only sharpen the match */ }
    }
    const hintCtx = { homeDir: os.homedir(), bases, recordedPaths };
    for (const hint of hints) {
      results[hint] = null;
      for (const candidate of candidatePathsForHint(hint, hintCtx)) {
        // Stat first: most candidates don't exist, and the sandbox gate may
        // scan conversation history.
        let isFile = false;
        try { isFile = fs.statSync(candidate).isFile(); } catch { /* missing */ }
        if (!isFile) continue;
        if (!await _isAllowedFileActionPath(ctx.userId, payload, candidate)) continue;
        results[hint] = candidate;
        break;
      }
    }
    return { results };
  },

  // Lightweight existence check for renderer previews. Same scope as
  // reveal/delete/read: workspace, current cid attachments, project library,
  // or an exact produced path already recorded on the conversation.
  'workspace.statPath': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read')) {
      throw new Error('path is outside the user workspace');
    }
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { exists: false, path: norm }; }
    return {
      exists: true,
      path: norm,
      isFile: st.isFile(),
      isDirectory: st.isDirectory(),
      size: st.size,
      mtimeMs: st.mtimeMs,
    };
  },

  'workspace.deletePath': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm)) {
      throw new Error('path is outside the user workspace');
    }

    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    if (!st.isFile() && !st.isDirectory()) return { ok: false, error: 'not_supported' };

    try {
      if (typeof shell.trashItem === 'function') await shell.trashItem(norm);
      else if (st.isDirectory()) fs.rmSync(norm, { recursive: true });
      else fs.unlinkSync(norm);
    } catch (err) {
      try {
        if (st.isDirectory()) fs.rmSync(norm, { recursive: true });
        else fs.unlinkSync(norm);
      }
      catch {
        return { ok: false, error: String((err as Error).message || 'delete failed') };
      }
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
      const fileIndexer = require('../features/file_indexer') as { invalidateFileCache?: (userId: string, absPath: string) => void };
      fileIndexer.invalidateFileCache?.(ctx.userId, norm);
    } catch { /* cache invalidation is best-effort */ }

    return { ok: true, path: norm };
  },

  // Resolve a per-conversation attachment's absolute path. The renderer's
  // chip carries (cid, name) but the in-app file viewer's contract is
  // "abs path in"; we go through `resolveAttachmentAbsPath` so the same
  // safe-name / traversal / not-a-file gates the chat-media:// handler
  // already enforces apply here.
  'attachments.absPath': async (payload, ctx) => {
    const cid = payload?.cid;
    const name = payload?.name;
    if (typeof cid !== 'string' || !cid) throw new Error('missing cid');
    if (typeof name !== 'string' || !name) throw new Error('missing name');
    await chatAttachments.warmConversationSpace(ctx.userId, cid);
    const r = chatAttachments.resolveAttachmentAbsPath(ctx.userId, cid, name);
    if (!r.ok) {
      const err = r as { code?: string; error?: string };
      return { ok: false, error: err.error || err.code || 'failed' };
    }
    return { ok: true, path: r.absPath, kind: r.kind };
  },

  // Diagnose a failed <img>/<video> request without returning or reporting a
  // local path. Monitor uses the stable reason to distinguish missing/moved
  // files from unsupported/oversized media and browser decode/stream errors.
  'media.diagnose': async ({ url }, ctx) => {
    let parsed: URL;
    try { parsed = new URL(String(url || '')); }
    catch { return { diagnosis: 'invalid_url' }; }
    if (parsed.protocol !== 'chat-media:') return { diagnosis: 'unsupported_scheme' };
    const host = parsed.hostname.toLowerCase();
    if (host === 'local') {
      const absPath = chatMediaLocalPathFromUrl(parsed.toString());
      if (!absPath) return { diagnosis: 'invalid_url' };
      const resolved = chatAttachments.resolveLocalMediaPath(absPath);
      if (!resolved.ok) {
        return { diagnosis: (resolved as { code?: string }).code || 'unavailable' };
      }
      if (path.extname(resolved.absPath).toLowerCase() === '.svg') {
        const svg = chatAttachments.materializeLocalDisplaySvg(resolved.absPath);
        if (!svg.ok) return { diagnosis: (svg as { code?: string }).code || 'unavailable', media_kind: resolved.kind };
      }
      return { diagnosis: 'available', media_kind: resolved.kind };
    }
    if (host === 'cid') {
      let decoded = '';
      try { decoded = decodeURIComponent(parsed.pathname || '').replace(/^\/+/, ''); }
      catch { return { diagnosis: 'invalid_url' }; }
      const segments = decoded.split('/');
      const cid = segments.shift() || '';
      const name = segments.join('/');
      if (!cid || !name) return { diagnosis: 'invalid_url' };
      const resolved = chatAttachments.resolveAttachmentAbsPath(ctx.userId, cid, name);
      if (!resolved.ok) {
        return { diagnosis: (resolved as { code?: string }).code || 'unavailable' };
      }
      return { diagnosis: 'available', media_kind: resolved.kind };
    }
    return { diagnosis: 'unknown_route' };
  },

  // Read a file's text content for the in-app preview overlay
  // (markdown / plain text — pdf and html are streamed via `chat-media://`
  // instead). Same scope as the file actions above: active workspace ∪ the
  // attachment dir of the current cid ∪ exact recorded produced files. Full
  // reads keep the 2 MB cap because their contents cross IPC.
  'produced.readText': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    let st: fs.Stats;
    try { st = await fs.promises.stat(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    source.assertCurrent();
    if (!st.isFile()) return { ok: false, error: 'not_found' };
    const MAX_TEXT_BYTES = 2 * 1024 * 1024;
    if (st.size > MAX_TEXT_BYTES) {
      return { ok: false, error: 'too_large', size: st.size, cap: MAX_TEXT_BYTES };
    }
    let text: string;
    try {
      text = await fs.promises.readFile(norm, 'utf8');
    }
    catch (err) { return { ok: false, error: String((err as Error).message || 'read failed') }; }
    // Strip UTF-8 BOM so markdown / json don't render a leading invisible char.
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    source.assertCurrent();
    return { ok: true, text, size: st.size };
  },

  // Convert modern Office files into a local, sandboxed HTML preview.
  // This is a content preview, not a high-fidelity Office layout renderer.
  // It shares the same path scope as produced.readText and revealPath.
  'produced.officePreviewHtml': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    const kind = officePreviewKindForExt(path.extname(norm).toLowerCase());
    if (!kind) return { ok: false, error: 'unsupported' };
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    if (!st.isFile()) return { ok: false, error: 'not_found' };
    const MAX_OFFICE_PREVIEW_BYTES = 50 * 1024 * 1024;
    if (st.size > MAX_OFFICE_PREVIEW_BYTES) {
      return { ok: false, error: 'too_large', size: st.size, cap: MAX_OFFICE_PREVIEW_BYTES };
    }
    const cacheKey = `${norm}:${st.size}:${st.mtimeMs}:${payload?.mode === 'card' ? 'card' : 'full'}:${_officePreviewEngineStamp()}`;
    source.assertCurrent();
    const cached = _officePreviewCacheGet(cacheKey);
    if (cached) {
      source.assertCurrent();
      return {
        ok: true,
        html: cached.html,
        kind: cached.kind,
        size: st.size,
        cached: true,
        ...(cached.renderedBy ? { renderedBy: cached.renderedBy } : {}),
        ...(cached.fallbackReason ? { fallbackReason: cached.fallbackReason } : {}),
        ...(cached.slideCount !== undefined ? { slideCount: cached.slideCount } : {}),
            ...(cached.renderedPages !== undefined ? { renderedPages: cached.renderedPages } : {}),
      };
    }
    const compact = payload?.mode === 'card';

    try {
      const preview = await buildOfficePreview({
        absPath: norm,
        kind,
        title: path.basename(norm),
        compact,
      });
      // Keep the entry proof across conversion: a revoked result must never
      // enter the path cache and later be delivered through another source.
      source.assertCurrent();
      _officePreviewCachePut(cacheKey, preview);
      source.assertCurrent();
      return {
        ok: true,
        html: preview.html,
        kind,
        size: st.size,
        renderedBy: preview.renderedBy,
        ...(preview.fallbackReason ? { fallbackReason: preview.fallbackReason } : {}),
        ...(preview.slideCount !== undefined ? { slideCount: preview.slideCount } : {}),
        ...(preview.renderedPages !== undefined ? { renderedPages: preview.renderedPages } : {}),
      };
    } catch (err) {
      return { ok: false, error: String((err as Error).message || 'preview failed') };
    }
  },

  // Full-deck OfficeCLI PDF export for the office viewer header button.
  // Same path scope as produced.officePreviewHtml. The PDF lands in a
  // per-user cache dir keyed by source identity + engine binary mtime (same
  // stamp as the HTML preview cache, so an officecli upgrade invalidates
  // stale PDFs) and is then opened with the OS PDF viewer.
  'produced.officePreviewPdf': async (payload, ctx) => {
    const target = payload?.path;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    const norm = path.resolve(target);
    const source = await capturePersonalBotFileScope(ctx.userId, payload?.cid);
    if (!await _isAllowedFileActionPath(ctx.userId, payload, norm, 'read', source)) {
      throw new Error('path is outside the user workspace');
    }
    source.assertCurrent();
    const kind = officePreviewKindForExt(path.extname(norm).toLowerCase());
    if (!kind) return { ok: false, error: 'unsupported' };
    let st: fs.Stats;
    try { st = fs.statSync(norm); }
    catch { return { ok: false, error: 'not_found' }; }
    if (!st.isFile()) return { ok: false, error: 'not_found' };
    const key = `${norm}:${st.size}:${st.mtimeMs}:${_officePreviewEngineStamp()}`;
    const stem = createHash('sha256').update(key).digest('hex').slice(0, 16);
    const outPath = path.join(userLocalRoot(ctx.userId), 'office-preview', `${stem}.pdf`);
    try {
      if (!fs.existsSync(outPath)) {
        const rendered = await renderOfficeToPdf({ absPath: norm, outPath });
        source.assertCurrent();
        if ('error' in rendered) return { ok: false, error: rendered.error };
        _pruneOfficePreviewPdfDir(path.dirname(outPath));
      }
    } catch (err) {
      return { ok: false, error: String((err as Error).message || 'pdf failed') };
    }
    // This also fences the existing-PDF cache path. Never recapture source
    // authority after rendering or immediately before the OS dispatch.
    source.assertCurrent();
    const openErr = await shell.openPath(outPath);
    source.assertCurrent();
    if (openErr) return { ok: false, error: openErr };
    return { ok: true, path: outPath };
  },

  // Write a UTF-8 text file into the workspace (or current cid's attachment
  // dir). Sandbox parity with `produced.readText`: same scope, same 2MB cap on
  // the resulting bytes — the chat-md drawer is the sole caller today, and
  // the file's job is "human edits the LLM's md output", so anything larger
  // belongs in the OS editor (open via reveal).
  'produced.writeText': async (payload, ctx) => {
    const target = payload?.path;
    const content = payload?.content;
    if (typeof target !== 'string' || !target) {
      throw new Error('missing path');
    }
    if (typeof content !== 'string') {
      throw new Error('missing content');
    }
    const MAX_TEXT_BYTES = 2 * 1024 * 1024;
    const bytes = Buffer.byteLength(content, 'utf8');
    if (bytes > MAX_TEXT_BYTES) {
      return { ok: false, error: 'too_large', size: bytes, cap: MAX_TEXT_BYTES };
    }
    const norm = path.resolve(target);
    if (!isPathAllowed(norm, await _ipcFileSandboxAllowedRoots(ctx.userId, payload))) {
      throw new Error('path is outside the user workspace');
    }

    try {
      fs.writeFileSync(norm, content, 'utf8');
    } catch (err) {
      return { ok: false, error: String((err as Error).message || 'write failed') };
    }
    return { ok: true, size: bytes };
  },

  // Read the install data root (`<container>/data`) — read-only display
  // for the settings page "Data root" row. WS_ROOT is process-stable so
  // no async work is needed.
  'app.dataRootPath': async () => ({ ok: true, path: WS_ROOT }),
  'app.threadLayout': async ({ compact, details }, { sender }) => {
    if (typeof compact !== 'boolean' || typeof details !== 'boolean') throw new Error('invalid thread layout');
    const win = BrowserWindow.fromWebContents(sender);
    if (win) fitThreadWindow(win, { compact, details });
    return { ok: true };
  },

  // Open the install data root in the OS file manager. WS_ROOT is the
  // only path this opens — no caller-supplied path, so no sandbox check.
  'app.openDataRoot': async () => {
    const target = WS_ROOT;
    if (!fs.existsSync(target)) throw new Error('data root not found');
    shell.openPath(target);
    return { ok: true, path: target };
  },

  // Internal debug panel data is stripped from the open-source build. Keep stable
  // handler shapes so stale renderer calls receive empty results.
  'devtools.listArchives':  async () => ({ items: [] }),
  'devtools.readArchive':   async () => ({ item: null }),
  'devtools.clearArchives': async () => ({ ok: true }),
  'devtools.getNativeSearchEnabled': async () => ({ enabled: true }),
  'devtools.setNativeSearchEnabled': async () => ({ enabled: true }),
  'devtools.skillMetricsReport': async ({ sinceDays } = {}) => {
    const { aggregateSkillMetrics } = await import('../features/skill_metrics');
    return aggregateSkillMetrics({ sinceDays: Number.isFinite(sinceDays) ? Number(sinceDays) : undefined });
  },

  // User-account login (Google OAuth). Stripped from the open-source build.

  // User feedback from Settings. Depends on the account session for Server auth.

  // Multi-device sync. Stripped from the open-source build (depends on account).

  // Local coding CLI agents (Claude Code, Codex, etc.). Kept in the open-source
  // build; the renderer's External Agent picker depends on localAgents.list.
  ...localAgentsHandlers,

  // P3394 external-agent gateways — the agent-modal 「外接」tab (P3394 way):
  // a picked CLI joins through a managed p3394-gateway instead of direct CLI
  // dispatch, so ANY agent speaks the same protocol.
  ...p3394ExternalHandlers,

  // Quality validator — renderer reads persisted ValidationReports to display
  // why a spec write / marketplace install was rejected.
  ...qualityHandlers,
  // Connectors (MCP-based). User-installed MCP servers expose tools to commander + selected
  // agents. No Server dependency, so kept in the open-source build.
  ...connectorsHandlers,

  // Local two-way messaging gateway. Platform credentials never cross this
  // handler table; the dedicated IPC module returns metadata-only DTOs.
  ...messagingHandlers,

  // Personal context connector (Feishu user OAuth + resource sync). Credential
  // material never crosses this table; status DTOs only.
  ...touchpointHandlers,

  // 个人 Bot 本地工作台（P0-A1）：会话归属、Bot 列举与会话历史。任务、事件
  // 和产物仍走 cogseed_backend 的同一套记录；所有权与工作区由主进程校验。
  ...personalBotHandlers,
  ...eduSeedBotHandlers,

  // In-app update reminders. Machine-local state; the server contract is
  // GET {COGSEED_API_BASE_URL}/updates/latest with withCommonHeaders().
  ...updatesHandlers,

  // CogSeed Hub account — desktop-side account management against the Hub
  // account service. Tokens never cross this table; renderer-safe status DTOs only.
  ...hubAccountHandlers,
  ...a2aReceptionHandlers,

  // Client-side Skill contribution preparation. All content inspection remains
  // in main; renderer receives only bounded, renderer-safe projections.
  ...contributionHandlers,

  // Cross-session memory UI — view/edit/import/export over features/memory.ts.
  ...memoryHandlers,

  // User-authored ontology categories, entities and relationships. Personal
  // profile facts and formal assets remain in their existing source stores.
  ...ontologyGraphHandlers,
  ...semanticaSettingsHandlers,

  // Evidence-backed cognition assets. Confirmation reuses the canonical
  // memory write path; these handlers own only longitudinal evidence, review,
  // reuse, and growth state.
  ...(cognitionHandlers as Record<string, unknown>),

  // 转写纠错词表与清理产物。词表是用户确认过的
  // wrong→correct 纠错对；扫描只产候选，替换必须显式接受，原文永不就地改写
  // （apply 只产出清理版 + run 快照，见 features/transcript_correction_runs）。
  ...transcriptHandlers,
  ...meetingHandlers,

  // P3394 TaskContinuationSnapshot and ContextReuseReceipt handlers for
  'kb.conflict.draftCandidate': async ({ conflict } = {}, _ctx) => {
    const { buildMathConflictCandidateDraft } = await import('../features/kb_agent/math/conflict-candidate');
    return { ok: true, draft: buildMathConflictCandidateDraft(conflict) };
  },
};

export const _libraryDraftHandlersForTest = {
  'contexts.attachToDraft': invokeHandlers['contexts.attachToDraft'],
  'spaces.files.attachToDraft': invokeHandlers['spaces.files.attachToDraft'],
};

/** The isolated Electron page fixture also forwards these two approved routes. */
export const _personalBotArtifactHandlersForTest = {
  'personal_bot.artifacts_list': invokeHandlers['personal_bot.artifacts_list'],
  'personal_bot.artifact_action': invokeHandlers['personal_bot.artifact_action'],
};

// ── Stream handlers ──────────────────────────────────────────────────────
// Contract: `async function*(payload, ctx) yielding SSE-shape events`.
// The runtime ensures a terminal `{ type: 'done' }` is always sent, even on
// unexpected throws.

// 活跃会话流注册表。interaction-hub 的广播按 `${uid}:${cid}`
// 找到当前活跃的 sendStream，把交互事件塞进它的队列（同会话并发流以后到
// 者为准——会话串行，正常只有一条活跃流）。
const _activeChatInteractionStreams = new Map<string, (event: unknown) => void>();
setInteractionBroadcast((uid, event) => {
  const typed = event as { type?: string; cid?: string };
  const push = _activeChatInteractionStreams.get(`${uid}:${typed.cid}`);
  if (push) push(event);
  if (users.getActiveUserId() === uid) {
    if (typed.type === 'chat.interaction.requested') {
      broadcastToRenderer('chat-interaction:requested', event);
    } else if (typed.type === 'chat.interaction.closed') {
      broadcastToRenderer('chat-interaction:closed', event);
    }
  }
});

/**
 * 后台跑一次接待：IPC 不等结果，结果经 `a2a:relay` 推回渲染层。
 *
 * 失败不重试——relay 投递即删，没有可重放的消息；台账已经把这条记成 failed，
 * 对端在运行侧也会收到一句失败说明（不会挂着）。
 */
function _startA2AReceptionAnswer(userId: string, question: ReceptionQuestion): void {
  void (async () => {
    let status = 'failed';
    try {
      const result = await runReception(userId, question);
      status = result.status;
    } catch (error) {
      log.warn('a2a reception run crashed', {
        conversationId: question.conversationId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // 与 `relay-pump` 用同一个事件通道：渲染层只认 `a2a:relay`。
    broadcastToRenderer('a2a:relay', {
      type: 'reception-result',
      conversationId: question.conversationId,
      messageId: question.messageId,
      status,
    });
  })();
}

/** 多 Agent 名单的形状检查：`undefined` → 缺省；非法项 → null（调用方拒绝整条）。 */
function _safeAgentIdList(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > 20) return null;
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string' || !safeId(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

const streamHandlers: Record<string, StreamHandler> = {
  'stt.results': async function* ({ sessionId }, ctx, signal) {
    if (typeof sessionId !== 'string' || !safeId(sessionId)) {
      yield { type: 'error', text: 'invalid session id' };
      return;
    }
    let lastPartial = '';
    while (!signal.aborted) {
      const partial = stt.currentPartial(ctx.userId, sessionId);
      if (partial && partial !== lastPartial) {
        lastPartial = partial;
        yield { type: 'event', event: { partial } };
      }
      if (stt.isSessionDone(ctx.userId, sessionId)) {
        yield { type: 'event', event: { final: stt.currentFinal(ctx.userId, sessionId) } };
        return;
      }
      await new Promise((r) => setTimeout(r, 80));
    }
  },
  /**
   * Read-only aside answer. Deliberately NOT routed through groupChat.send /
   * bus.enqueue: doing so would append to the main transcript and add a second
   * dispatch path. The model is called directly with no tools, so the
   * read-only property is structural rather than enforced.
   */
  'aside.askStream': async function* ({ cid, anchor_index, anchor_msg_id, question, project_id }, ctx, signal) {
    if (!safeId(cid)) {
      yield { type: 'error', text: 'invalid cid' };
      return;
    }
    const conv = await chats.getConversation(ctx.userId, cid, project_id ?? null);
    if (!conv) {
      yield { type: 'error', text: 'conversation not found' };
      return;
    }
    try {
      const events = conversationAside.askAside(ctx.userId, {
        cid,
        // Prefer the message id: a normally-opened conversation's bubbles carry
        // no global index, only an id.
        ...(anchor_msg_id ? { anchorMsgId: String(anchor_msg_id) } : { anchorIndex: Number(anchor_index) }),
        question: String(question ?? ''),
        projectHint: conv.project_id ?? null,
        boundAgentId: conv.agent_id || null,
      }, {
        getAgent: (id: string) => agents.getAgentForUser(ctx.userId, id) as any,
        isAgentEnabled: (id: string) => isAgentEnabled(ctx.userId, id),
        stream: (opts) => modelClient.streamChatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          ...(opts.agentName ? { agentName: opts.agentName } : {}),
          // Explain-only: no skills in the prompt and NO tools at all. The
          // `disableTools` flag is what actually enforces this — `maxToolLoops: 0`
          // would be dropped as falsy and leave the full tool set attached.
          skillList: [],
          disableTools: true,
          abortSignal: signal,
        }) as AsyncIterable<{ type: string; text?: string }>,
      });
      for await (const event of events) {
        if (signal.aborted) return;
        yield event as { type: string; text?: string };
      }
    } catch (err) {
      yield { type: 'error', text: (err as Error).message };
    }
  },

  // KB grounded Q&A：ask_materials 证据边界内流式回答。
  // 只读管线：不进主对话/群聊 bus，不写 chats；无资料时明说（no_material）。
  'kbqa.askStream': async function* ({ space_id, dir, question, k, attach_paths, history, model }, ctx, signal) {
    if (space_id != null && (!safeId(space_id) || !await spaces.spaceExists(ctx.userId, space_id))) {
      yield { type: 'error', text: 'not_found' };
      return;
    }
    const q = String(question ?? '').trim();
    if (!q) {
      yield { type: 'error', text: 'empty question' };
      return;
    }
    // 渲染层传入当前所在个人库目录：空 = 整库检索；非空 = 只在该目录内检索。
    const dirScoped = typeof dir === 'string' && dir.trim() ? dir.trim().replace(/^\/+|\/+$/g, '') || null : null;
    // 用户在问答框模型配置里选的模型（provider+model）；未传则走默认优先级组
    const mo = (model && typeof model === 'object' &&
      typeof (model as { provider?: unknown }).provider === 'string' &&
      (model as { provider?: unknown }).provider &&
      typeof (model as { model?: unknown }).model === 'string' &&
      (model as { model?: unknown }).model)
      ? { provider: (model as { provider: string }).provider, model: (model as { model: string }).model }
      : undefined;
    try {
      const events = kbQa.kbAskStream(ctx.userId, {
        spaceId: space_id ? String(space_id) : null,
        dir: dirScoped,
        question: q,
        k: typeof k === 'number' ? k : undefined,
        attachPaths: Array.isArray(attach_paths) ? attach_paths.filter((p: unknown) => typeof p === 'string') : undefined,
        history: Array.isArray(history) ? history.filter((h: any) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') : undefined,
      }, {
        stream: (opts) => modelClient.streamChatWithModel({
          userId: opts.userId,
          message: opts.message,
          systemPrompt: opts.systemPrompt,
          sessionId: opts.sessionId,
          // 单问无状态：持久会话可能带入先前目录或空间的检索内容，破坏当前
          // 证据边界。多轮上下文由渲染层通过 history 文本参数显式提供，
          // 不复用模型侧会话记忆。
          ephemeralSession: true,
          // 只回答问题：不给工具、不进技能（disableTools 才是真正强制项）。
          skillList: [],
          disableTools: true,
          ...(mo ? { modelOverride: mo } : {}),
          abortSignal: signal,
        }) as AsyncIterable<{ type: string; text?: string }>,
      });
      for await (const event of events) {
        if (signal.aborted) return;
        yield event as { type: string; text?: string };
      }
    } catch (err) {
      yield { type: 'error', text: (err as Error).message };
    }
  },

  // Knowledge-agent mode shares the CogSeed AgentRunner under a scoped profile.
  // It is not a nested model call: this entry starts the same runtime with a
  // closed KB tool allowlist and unified KB/Ontology/KSTAR context projection.
  'kbqa.agentStream': async function* ({ space_id, dir, question, cid, mode: mode_input, attach_paths, history, model, max_kb_chunks, max_ontology_records, max_kstar_assets }, ctx, signal) {
    const q = String(question ?? '').trim();
    if (!q) {
      yield { type: 'error', text: 'empty question' };
      return;
    }
    const dirScoped = typeof dir === 'string' && dir.trim() ? dir.trim().replace(/^\/+|\/+$/g, '') || null : null;
    const modeRaw = typeof mode_input === 'string' ? mode_input : 'kb_agent';
    const mode = modeRaw === 'strict_kb' || modeRaw === 'core_agent' ? modeRaw : 'kb_agent';
    const mo = (model && typeof model === 'object'
      && typeof (model as { provider?: unknown }).provider === 'string'
      && (model as { provider?: unknown }).provider
      && typeof (model as { model?: unknown }).model === 'string'
      && (model as { model?: unknown }).model)
      ? { provider: (model as { provider: string }).provider, model: (model as { model: string }).model }
      : undefined;
    try {
      const events = kbQaAgent.kbAgentStream(ctx.userId, {
        query: q,
        spaceId: space_id ? String(space_id) : null,
        dir: dirScoped,
        cid: cid ? String(cid) : null,
        mode,
        attachPaths: Array.isArray(attach_paths) ? attach_paths.filter((p: unknown) => typeof p === 'string') : undefined,
        history: Array.isArray(history) ? history.filter((h: any) => h && (h.role === 'user' || h.role === 'assistant') && typeof h.content === 'string') : undefined,
        ...(mo ? { model: mo } : {}),
        ...(Number.isFinite(Number(max_kb_chunks)) ? { maxKbChunks: Number(max_kb_chunks) } : {}),
        ...(Number.isFinite(Number(max_ontology_records)) ? { maxOntologyRecords: Number(max_ontology_records) } : {}),
        ...(Number.isFinite(Number(max_kstar_assets)) ? { maxKstarAssets: Number(max_kstar_assets) } : {}),
      });
      for await (const event of events) {
        if (signal.aborted) return;
        yield event;
      }
    } catch (err) {
      yield { type: 'error', text: (err as Error).message };
    }
  },

  'cogseed.task.events': async function* (payload, ctx, signal) {
    yield* cogseedBackend.cogseedIpcService.streamEvents(ctx.userId, payload, signal);
  },

  'cogseed.dashboard.watch': async function* (_payload, ctx, signal) {
    yield* cogseedBackend.cogseedIpcService.streamDashboardChanges(ctx.userId, signal);
  },

  [conversationsSendStreamContract.channel]: async function* (payload, ctx, signal) {
    const request = conversationsSendStreamContract.request.safeParse(payload);
    const { cid, content, attachments, use_selections, references, composer_references, recipient_agent_id, recipient_origin, execution_config, member_agent_ids, mention_agent_ids, execution_configs, submit_request_id, retry_message_id, retry_request_id, edit_message_id, exclude_from_learning, personal_bot_thread_request_id } = (request.success ? request.data : payload) as any;
    if (exclude_from_learning !== undefined && typeof exclude_from_learning !== 'boolean') { yield {type:'error',text:'invalid task learning choice'}; return; }
    if (!safeId(cid)) {
      yield { type: 'error', text: 'invalid cid' };
      return;
    }
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message' };
      return;
    }
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string') : [];
    const useSelections = Array.isArray(use_selections) ? use_selections : [];
    const refs = Array.isArray(references) ? references : [];
    if ((recipient_agent_id !== undefined || recipient_origin !== undefined)
      && (typeof recipient_agent_id !== 'string' || !safeId(recipient_agent_id)
        || !_isRecipientOrigin(recipient_origin))) {
      yield { type: 'error', text: 'invalid recipient route' };
      return;
    }
    // Per-task execution config (unified execution entry). Shape-check here;
    // the group-chat facade re-validates and drops stale/unknown values.
    if (execution_config !== undefined) {
      const ec: any = execution_config;
      const badShape = !ec || typeof ec !== 'object'
        || (ec.provider !== undefined && typeof ec.provider !== 'string')
        || (ec.model !== undefined && typeof ec.model !== 'string')
        || (ec.effort !== undefined && ec.effort !== 'off' && ec.effort !== 'low' && ec.effort !== 'high');
      if (badShape) {
        yield { type: 'error', text: 'invalid execution config' };
        return;
      }
    }
    // 多 Agent：只有形状在这里检查；「已启用 + 可派发」的逐个核验
    // 在 group-chat facade 内完成（任一失效即整条拒绝，不静默降级）。
    const memberIds = _safeAgentIdList(member_agent_ids);
    const mentionIds = _safeAgentIdList(mention_agent_ids);
    if ((member_agent_ids !== undefined && memberIds === null)
      || (mention_agent_ids !== undefined && mentionIds === null)) {
      yield { type: 'error', text: 'invalid member selection' };
      return;
    }
    if (execution_configs !== undefined
      && (!execution_configs || typeof execution_configs !== 'object' || Array.isArray(execution_configs))) {
      yield { type: 'error', text: 'invalid execution configs' };
      return;
    }
    // 提交幂等键：只做形状检查，语义在 group-chat facade。
    if (submit_request_id !== undefined
      && (typeof submit_request_id !== 'string' || !safeId(submit_request_id)
        || submit_request_id.length > 64)) {
      yield { type: 'error', text: 'invalid submit request id' };
      return;
    }
    if (composer_references !== undefined && (!submit_request_id || personal_bot_thread_request_id !== submit_request_id)) {
      yield { type: 'error', text: 'E_COMPOSER_REFERENCE_INVALID' };
      return;
    }
    const sendInput = {
      userId: ctx.userId, cid, text,
      ...(composer_references !== undefined ? { composer_references } : {}),
      ...(exclude_from_learning === true ? { exclude_from_learning: true } : {}),
      ...(atts.length ? { attachments: atts } : {}),
      ...(useSelections.length ? { use_selections: useSelections } : {}),
      ...(refs.length ? { references: refs } : {}),
      ...(recipient_agent_id ? { recipient_agent_id, recipient_origin } : {}),
      ...(execution_config ? { execution_config } : {}),
      ...(memberIds?.length ? { member_agent_ids: memberIds } : {}),
      ...(mentionIds?.length ? { mention_agent_ids: mentionIds } : {}),
      ...(execution_configs ? { execution_configs } : {}),
      ...(submit_request_id ? { submit_request_id } : {}),
    };
    let threadCurrent: (() => boolean) | undefined;
    if (personal_bot_thread_request_id !== undefined) {
      if (retry_message_id || retry_request_id || edit_message_id
        || !submit_request_id || personal_bot_thread_request_id !== submit_request_id) {
        yield { type: 'error', text: 'invalid personal bot thread request' };
        return;
      }
      try {
        const account = captureSessionAccountGuard(ctx.userId);
        const { capturePersonalBotThreadDispatch } = await import('../features/personal_bot_thread_submission');
        account();
        const current = await capturePersonalBotThreadDispatch(ctx.userId, personal_bot_thread_request_id, sendInput);
        threadCurrent = () => { account(); return current(); };
        threadCurrent();
        if (signal.aborted) return;
      } catch (error) {
        yield { type: 'error', text: (error as Error).message };
        return;
      }
    }
    // Legacy `conversations.stream` is now a thin wrapper around the
    // group_chat bus. Subscribe to the bus directly BEFORE calling
    // `groupChat.send` — `send` internally wakes the recipient worker
    // synchronously, and that worker's first state_changed / process events
    // can fire on the same microtask cycle as `send` returns. We also drain
    // the subscription while `send` is still in flight: plan-triggered runs
    // can spend real time dispatching/reconciling before `send` resolves,
    // but the bus is already carrying the agent's process/delta stream.
    //
    // We relay events until the bus is fully quiescent (no worker running
    // AND every actor's queue empty) — checked via the in-memory bus
    // state, since on-disk state.json briefly shows 'idle' in the gap
    // between an actor finishing and the next one's wake.
    const buf: GroupEvent[] = [];
    // chat.* 结构化事件：与老 stream:'group' 并行下发，
    // 渲染层 chat-stream 组件群消费；老消费方不受影响。
    const chatProjector = new GroupEventChatProjector();
    // 双向交互：interaction-hub 的 requested/closed 事件经活跃流
    // 注册表路由进本会话流（uid+cid 匹配），与投影事件同通道下发。
    const interactionBuf: unknown[] = [];
    const interactionStreamKey = `${ctx.userId}:${cid}`;
    const pushInteraction = (event: unknown) => {
      interactionBuf.push(event);
      notify();
    };
    _activeChatInteractionStreams.set(interactionStreamKey, pushInteraction);
    let wake: (() => void) | null = null;
    let cancelled = signal.aborted;
    const notify = () => {
      const w = wake; wake = null; w?.();
    };
    const onAbort = () => {
      cancelled = true;
      notify();
    };
    if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
    const unsub = groupChat.subscribeBus(ctx.userId, cid, (ev) => {
      buf.push(ev);
      notify();
    });
    let relayCount = 0;
    let processCount = 0;
    let firstProcessLogged = false;
    let sendDone = false;
    let acceptanceRelayed = false;
    let sendRes: Awaited<ReturnType<typeof groupChat.send>>
      | Awaited<ReturnType<typeof groupChat.retryFailedTurn>>
      | null = null;
    let sendErr: unknown = null;
    const sendPromise = (async () => {
      try {
        const retryMessageId = typeof retry_message_id === 'string' ? retry_message_id.trim() : '';
        const editMessageId = typeof edit_message_id === 'string' ? edit_message_id.trim() : '';
        if (retryMessageId && editMessageId) {
          throw new Error('message retry and edit cannot be combined');
        }
        sendRes = editMessageId
          ? await groupChat.replaceUserMessage({
              userId: ctx.userId,
              cid,
              messageId: editMessageId,
              text,
            })
          : retryMessageId
            ? await groupChat.retryFailedTurn({
              userId: ctx.userId,
              cid,
              failedMessageId: retryMessageId,
              visibleText: text,
              requestId: typeof retry_request_id === 'string' && safeId(retry_request_id)
                ? retry_request_id
                : `req-chat-retry-${genId12()}`,
            })
            : await groupChat.send({
                ...sendInput,
                ...(threadCurrent ? { isCurrent: threadCurrent } : {}),
              });
        // 新会话里第一次把 Hub Agent 纳入成员/点名/接收者时计一次会话启动。
        // 重试/编辑不重复计；标记文件保证同一会话同一 Agent 只发一次。
        if (!retryMessageId && !editMessageId
          && (sendRes as { ok?: boolean } | null)?.ok === true) {
          void recordAgentSessionStarts({
            agentIds: Array.from(new Set([
              ...(memberIds ?? []),
              ...(mentionIds ?? []),
              ...(recipient_agent_id ? [recipient_agent_id] : []),
            ])),
            cid,
            userId: ctx.userId,
          });
        }
      } catch (err) {
        sendErr = err;
      } finally {
        sendDone = true;
        notify();
      }
    })();
    void sendPromise;
    // A2A 接访会话里「不点名」的话是给本方助理的口径（FR-32/AC-14）：记下来供后续
    // 接待运行使用。只是旁路记录，发送本身已经照常走了本地流程。
    if (!retry_message_id && !edit_message_id) {
      const named = Array.isArray(mentionIds) && mentionIds.length > 0;
      void import('../features/a2a/instructions')
        .then((mod) => mod.rememberReceiverInstruction(ctx.userId, cid, text, named))
        .catch(() => null);
    }
    try {
      drainLoop: while (!cancelled) {
        while (interactionBuf.length) {
          yield { type: 'event', event: { stream: 'chat', data: interactionBuf.shift() } };
        }
        while (buf.length) {
          const ev = buf.shift()!;
          relayCount += 1;
          if (ev.type === 'process') {
            processCount += 1;
            if (!firstProcessLogged) {
              firstProcessLogged = true;
              log.info(`sendStream first process cid=${cid} actor=${(ev as any).actor || ''} kind=${(ev as any).data?.type || ''}`);
            }
          }
          for (const chatEvent of chatProjector.project(ev)) {
            yield { type: 'event', event: { stream: 'chat', data: chatEvent } };
          }
          yield { type: 'event', event: { stream: 'group', data: ev } };
        }
        if (sendDone) {
          if (sendErr) {
            const errText = sendErr instanceof Error ? sendErr.message : String(sendErr || 'send failed');
            yield { type: 'error', text: errText };
            return;
          }
          if (!sendRes?.ok) {
            yield { type: 'error', text: sendRes?.error || 'send failed' };
            return;
          }
          const receipt = sendRes as {
            accepted?: unknown;
            cid?: unknown;
            submit_request_id?: unknown;
          };
          if (!acceptanceRelayed
            && receipt.accepted === true
            && receipt.cid === cid
            && typeof receipt.submit_request_id === 'string'
            && receipt.submit_request_id === submit_request_id) {
            acceptanceRelayed = true;
            yield {
              type: 'accepted',
              accepted: true,
              cid,
              submit_request_id: receipt.submit_request_id,
              ...(personal_bot_thread_request_id && 'msg' in sendRes && sendRes.msg?.run_id
                ? { message_id: sendRes.msg.id, run_id: sendRes.msg.run_id }
                : {}),
            };
          }
          if (groupChat.busIsQuiescent(ctx.userId, cid)) break drainLoop;
        }
        if (cancelled) break;
        // 无事件时每 2s 唤醒，让循环重新检查 quiescence/cancelled 并关闭已结束的流。
        await new Promise<void>((resolve) => {
          let done = false;
          wake = () => { if (done) return; done = true; resolve(); };
          const t = setTimeout(() => { if (done) return; done = true; resolve(); }, 2000);
          if (typeof (t as unknown as { unref?: () => void }).unref === 'function') (t as unknown as { unref: () => void }).unref();
        });
      }
    } finally {
      log.info(`sendStream closed cid=${cid} relayed=${relayCount} process=${processCount} sendDone=${sendDone} cancelled=${cancelled}`);
      _activeChatInteractionStreams.delete(interactionStreamKey);
      try { unsub(); } catch { /* ignore */ }
      try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  },

  'groupChat.events': async function* ({ cid, untilIdle }, ctx, signal) {
    if (!safeId(cid)) {
      yield { type: 'error', text: 'invalid cid' };
      return;
    }
    if (untilIdle) {
      const buf: GroupEvent[] = [];
      let wake: (() => void) | null = null;
      let cancelled = signal.aborted;
      let sawWorkActivity = !groupChat.busIsQuiescent(ctx.userId, cid);
      let relayCount = 0;
      let processCount = 0;
      let firstProcessLogged = false;
      const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
      if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
      const unsub = groupChat.subscribeBus(ctx.userId, cid, (ev) => {
        buf.push(ev);
        const w = wake; wake = null; w?.();
      });
      try {
        /**
         * Safety fuse: before this stream closes on quiescence, synthesise a
         * final idle `state_changed` snapshot and relay it. The renderer's
         * liveness model clears its busy flag only when a non-running
         * snapshot arrives; the async status transition can land just after
         * this loop decides to return, leaving the UI stuck in "replying"
         * and the message queue stuck in "pending send".
         */
        const finalIdleSnapshot = async (): Promise<GroupEvent | null> => {
          if (!groupChat.busIsQuiescent(ctx.userId, cid)) return null;
          try {
            const state = await groupChat.readState(ctx.userId, cid);
            if (state.status === 'running') return null;
            const inFlight = Array.isArray(state.in_flight) ? state.in_flight : [];
            if (inFlight.length > 0) return null;
            return {
              type: 'state_changed',
              cid,
              state,
              active_turns: [],
            };
          } catch (err) {
            log.warn(`groupEvents final idle snapshot failed cid=${cid}: ${(err as Error).message}`);
            // The bus itself says idle; fall back to a minimal idle snapshot
            // so the renderer can still clear its busy flag and drain the
            // composer queue. Missing here would re-create the stuck-pending
            // bug for a file-read failure.
            return {
              type: 'state_changed',
              cid,
              state: {
                version: 1,
                status: 'idle' as const,
                last_active_at: new Date().toISOString(),
                in_flight: [],
              },
              active_turns: [],
            };
          }
        };
        while (!cancelled) {
          while (buf.length) {
            const ev = buf.shift()!;
            if (ev.type === 'process') sawWorkActivity = true;
            if (ev.type === 'artifact_created') sawWorkActivity = true;
            if (ev.type === 'message') {
              const msg = (ev as any).msg;
              if (msg && msg.from !== 'user') sawWorkActivity = true;
            }
            if (ev.type === 'state_changed') {
              const st = ev.state;
              const inFlight = Array.isArray(st?.in_flight) ? st.in_flight : [];
              if (st?.status === 'running' || inFlight.length > 0 || !groupChat.busIsQuiescent(ctx.userId, cid)) {
                sawWorkActivity = true;
              }
            }
            relayCount += 1;
            if (ev.type === 'process') {
              processCount += 1;
              if (!firstProcessLogged) {
                firstProcessLogged = true;
                log.info(`groupEvents first process cid=${cid} actor=${(ev as any).actor || ''} kind=${(ev as any).data?.type || ''}`);
              }
            }
            yield ev;
            if (sawWorkActivity && groupChat.busIsQuiescent(ctx.userId, cid)) {
              const snap = await finalIdleSnapshot();
              if (snap) {
                yield snap;
                return;
              }
              // State flipped again while we were reading (a new turn raced
              // in). Keep the stream open; fresh events will arrive shortly.
            }
          }
          if (sawWorkActivity && groupChat.busIsQuiescent(ctx.userId, cid)) {
            const snap = await finalIdleSnapshot();
            if (snap) {
              yield snap;
              return;
            }
          }
          if (cancelled) break;
          // 无事件时每 2s 唤醒，让循环重新检查 quiescence/cancelled 并关闭已结束的流。
        await new Promise<void>((resolve) => {
          let done = false;
          wake = () => { if (done) return; done = true; resolve(); };
          const t = setTimeout(() => { if (done) return; done = true; resolve(); }, 2000);
          if (typeof (t as unknown as { unref?: () => void }).unref === 'function') (t as unknown as { unref: () => void }).unref();
        });
        }
      } finally {
        log.info(`groupEvents closed cid=${cid} relayed=${relayCount} process=${processCount} cancelled=${cancelled}`);
        try { unsub(); } catch { /* ignore */ }
        try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
      }
      return;
    }
    for await (const ev of groupChat.streamEvents(ctx.userId, cid, { abortSignal: signal })) {
      yield ev;
    }
  },

  // Long-lived global stream the renderer opens once on boot. Each
  // auto-task fire produces a `conv_created` event so the sidebar can
  // reload its conv list (manual runs mutate the list locally, but auto
  // fires create the conv from main with no other notification path).
  'autoTasks.events': async function* (_payload, ctx, signal) {
    const buf: autoTasks.AutoFireEvent[] = [];
    let wake: (() => void) | null = null;
    let cancelled = signal.aborted;
    const onAbort = () => { cancelled = true; const w = wake; wake = null; w?.(); };
    if (!cancelled) signal.addEventListener('abort', onAbort, { once: true });
    const unsub = autoTasks.subscribeUserFires(ctx.userId, (ev) => {
      buf.push(ev);
      const w = wake; wake = null; w?.();
    });
    try {
      while (!cancelled) {
        while (buf.length) {
          const ev = buf.shift()!;
          yield { type: 'event', event: ev };
        }
        if (cancelled) break;
        // 无事件时每 2s 唤醒，让循环重新检查取消状态。
        await new Promise<void>((resolve) => {
          let done = false;
          wake = () => { if (done) return; done = true; resolve(); };
          const t = setTimeout(() => { if (done) return; done = true; resolve(); }, 2000);
          if (typeof (t as unknown as { unref?: () => void }).unref === 'function') (t as unknown as { unref: () => void }).unref();
        });
      }
    } finally {
      try { unsub(); } catch { /* ignore */ }
      try { signal.removeEventListener?.('abort', onAbort); } catch { /* ignore */ }
    }
  },

  'skills.chat.sendStream': async function* ({ id, content, model_text, attachments }, ctx, signal) {
    if (!skills.isValidSkillId(id)) {
      yield { type: 'error', text: 'invalid skill id' };
      return;
    }
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message' };
      return;
    }
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    // skills 聊天流并行下发 chat.* 结构化事件（与主会话
    // 同契约），渲染层 chat-stream 面板统一消费。
    const projector = createChatEventProjectorState({ turnId: `skill-${id}-${Date.now()}`, cid: id, actorId: id });
    for await (const ev of skills.streamSendToSkillChat(ctx.userId, id, text, {
      abortSignal: signal,
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    })) {
      for (const chatEvent of projectUpstreamEvent(projector, ev)) {
        yield { type: 'event', event: { stream: 'chat', data: chatEvent } };
      }
      yield ev;
    }
  },

  'agents.chat.sendStream': async function* ({ id, content, model_text, attachments }, ctx, signal) {
    if (!safeId(id)) {
      yield { type: 'error', text: 'invalid agent id' };
      return;
    }
    const text = (content || '').trim();
    if (!text) {
      yield { type: 'error', text: 'empty message' };
      return;
    }
    const modelText = typeof model_text === 'string' ? model_text.trim() : '';
    const atts = Array.isArray(attachments) ? attachments.filter((n: any) => typeof n === 'string' && n) : [];
    // agents 聊天流同上。
    const projector = createChatEventProjectorState({ turnId: `agent-${id}-${Date.now()}`, cid: id, actorId: id });
    for await (const ev of agents.streamSendToAgentEditChat(ctx.userId, id, text, {
      abortSignal: signal,
      ...(atts.length ? { attachments: atts } : {}),
      ...(modelText ? { modelText } : {}),
    })) {
      for (const chatEvent of projectUpstreamEvent(projector, ev)) {
        yield { type: 'event', event: { stream: 'chat', data: chatEvent } };
      }
      yield ev;
    }
  },

  'space.kb.events': async function* ({ spaceId }, ctx, signal) {
    if (!safeId(spaceId)) {
      yield { type: 'error', text: 'invalid spaceId' };
      return;
    }
    const queue: import('../features/project_library_indexer').SpaceLibraryStatusEvent[] = [];
    let notify: (() => void) | null = null;
    const listener = (ev: import('../features/project_library_indexer').SpaceLibraryStatusEvent) => {
      if (ev.userId !== ctx.userId || ev.spaceId !== spaceId) return;
      queue.push(ev);
      notify?.();
    };
    spaceLibraryIndexer.spaceLibraryEvents.on('status', listener);
    const abortPromise = new Promise<void>((r) => {
      if (signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    try {
      while (!signal.aborted) {
        if (queue.length) {
          yield { type: 'event', event: queue.shift()! };
          continue;
        }
        await Promise.race([
          new Promise<void>((r) => { notify = () => { notify = null; r(); }; }),
          abortPromise,
        ]);
      }
    } finally {
      spaceLibraryIndexer.spaceLibraryEvents.off('status', listener);
    }
  },

  // Long-lived subscription: each kb_indexer status transition (pending →
  // processing → ready / failed, plus deletes) is pushed to the renderer so
  // UI chips update live without polling. Filter to the caller's uid — in the
  // current single-active-user world that's the only uid anyway, but the
  // guard keeps us honest when multi-uid lands.
  'kb.events': async function* (_payload, ctx, signal) {
    const queue: import('../features/kb_indexer').KbStatusEvent[] = [];
    let notify: (() => void) | null = null;
    const listener = (ev: import('../features/kb_indexer').KbStatusEvent) => {
      if (ev.userId !== ctx.userId) return;
      queue.push(ev);
      notify?.();
    };
    kbIndexer.kbEvents.on('status', listener);
    const abortPromise = new Promise<void>((r) => {
      if (signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    try {
      while (!signal.aborted) {
        if (queue.length) {
          yield { type: 'event', event: queue.shift()! };
          continue;
        }
        await Promise.race([
          new Promise<void>((r) => { notify = () => { notify = null; r(); }; }),
          abortPromise,
        ]);
      }
    } finally {
      kbIndexer.kbEvents.off('status', listener);
    }
  },

  // Streams a single PTY terminal session's output to the renderer. Opened by
  // terminal-panel.js after `terminal.create`. Filters to the owning user +
  // session id. Raw bytes (ANSI intact) are forwarded for xterm.js to render.
  'terminal.stream': async function* (
    payload: { session_id?: unknown },
    ctx,
    signal,
  ) {
    const sessionId = typeof payload?.session_id === 'string' ? payload.session_id : '';
    if (!sessionId) {
      yield { type: 'error', error: 'invalid session_id' };
      return;
    }
    const queue: Array<{ kind: 'output'; data: string } | { kind: 'exit'; exitCode: number | null }> = [];
    let notify: (() => void) | null = null;
    const onData = (ev: { userId: string; sessionId: string; chunk: string }) => {
      if (ev.userId !== ctx.userId || ev.sessionId !== sessionId) return;
      queue.push({ kind: 'output', data: ev.chunk });
      notify?.();
    };
    const onExit = (ev: { userId: string; sessionId: string; exitCode: number | null }) => {
      if (ev.userId !== ctx.userId || ev.sessionId !== sessionId) return;
      queue.push({ kind: 'exit', exitCode: ev.exitCode });
      notify?.();
    };
    terminalEvents.on('data', onData);
    terminalEvents.on('exit', onExit);
    const abortPromise = new Promise<void>((r) => {
      if (signal.aborted) r();
      else signal.addEventListener('abort', () => r(), { once: true });
    });
    try {
      while (!signal.aborted) {
        if (queue.length) {
          const item = queue.shift()!;
          if (item.kind === 'output') yield { type: 'output', data: item.data };
          else yield { type: 'exit', exit_code: item.exitCode };
          continue;
        }
        await Promise.race([
          new Promise<void>((r) => { notify = () => { notify = null; r(); }; }),
          abortPromise,
        ]);
      }
    } finally {
      terminalEvents.off('data', onData);
      terminalEvents.off('exit', onExit);
    }
  },
};

// ── Runtime ──────────────────────────────────────────────────────────────

interface StreamState { cancelled: boolean; controller: AbortController; sender: WebContents; accountGuard?: () => void }
const activeStreams = new Map<string, StreamState>();

function cancelRendererStream(state: StreamState): void {
  if (state.cancelled) return;
  state.cancelled = true;
  state.controller.abort();
}

export function stopRendererStreams(): void {
  for (const state of activeStreams.values()) cancelRendererStream(state);
}
/** process 事件批量窗口：16ms 内相邻 delta 打包成一条 IPC 消息。 */
const STREAM_BATCH_WINDOW_MS = 16;
/** 单条批量消息最多携带的 process 事件数（防止长时间突发时包过大）。 */
const STREAM_BATCH_MAX = 64;

/**
 * Resolve the current user context for an IPC request. `user.init` must be
 * callable without context (bootstrap); every other handler gets a resolved
 * `userId` injected.
 */
async function resolveContext(sender: WebContents): Promise<IpcContext> {
  const user = await users.getOrCreateSelfUser();
  return { userId: user.user_id, user, sender };
}

/** P3394 Bridge IPC port: renderer-initiated inbound port with
 *  sender identity pinned to the local agent, and main→renderer pushes on the
 *  `p3394.bridge.push` channel. */
export const p3394BridgeIpcPort = new P3394IpcChannel('ipc', {
  sendToRenderer: (payload) => broadcastToRenderer('p3394.bridge.push', payload),
});

export function register(): void {
  onConsultationChanged(({ userId, conversationId }) => {
    if (userId === users.getActiveUserId()) broadcastToRenderer('a2a:consultation', { conversationId });
  });
  // A2A 在线心跳（D-3/FR-25）：没心跳所有人都离线，而离线联系人在 @ 面板里不可选
  // （AC-03），所以发送侧必须先让自己「在线」。
  try {
    startPresenceHeartbeat(_activeUserIdForPicker());
  } catch (error) {
    log.warn('a2a presence heartbeat failed to start', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // A2A relay 泵：relay 投递即删，主进程是唯一消费者，渲染层只收 `a2a:relay`
  // 推送（AC-04/05 的接待不依赖用户正开在某个会话里）。
  try {
    startRelayPump({
      activeUserId: () => users.getActiveUserId(),
      onEvent: (event) => broadcastToRenderer('a2a:relay', event),
    });
  } catch (error) {
    log.warn('a2a relay pump failed to start', {
      error: error instanceof Error ? error.message : String(error),
    });
  }

  // Desktop live-refresh rail: every persisted group-chat message (external
  // channel inbound included — nothing in the renderer holds a stream for
  // those conversations) is pushed to all windows so the sidebar and the
  // open conversation can refresh without a manual reload.
  setGroupChatMessageBroadcaster((info) => {
    broadcastToRenderer('conversations:updated', info);
  });

  // Cognition change rail: every cognition/recall store
  // write broadcasts a lightweight {collection, generation} notice on
  // `cognition:changed`; renderer panels subscribe and re-read only affected
  // blocks (generation is diagnostic; debounce may coalesce sequence values).
  // Replaces the 4s capture poll, the
  // usage-receipt CustomEvent and the manual refresh button.
  setCognitionChangeBroadcaster((notice) => {
    broadcastToRenderer('cognition:changed', notice);
  });

  const handleInvoke = async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender, event.senderFrame)) {
      log.warn('rejected invoke from untrusted renderer');
      return { ok: false, error: 'untrusted ipc sender', code: 'E_IPC_SENDER' };
    }
    const envelope = parseInvokeEnvelope(request);
    if (!envelope) return { ok: false, error: 'invalid ipc request', code: 'E_IPC_REQUEST' };
    const { channel, payload } = envelope;
    const handler = invokeHandlers[channel];
    if (!handler) return { ok: false, error: `unknown channel: ${channel}` };
    try {
      const ctx = await resolveContext(event.sender);
      const assertCurrent = captureBotDesktopScope(ctx.userId);
      const result = await handler(payload || {}, ctx);
      // These actions intentionally terminate the session that admitted them.
      if (channel !== 'hub-account.logout' && channel !== 'hub-account.delete_account') assertCurrent();
      return { ok: true, ...(result || {}) };
    } catch (err) {
      const normalized = normalizeAppError(err);
      const rawCode = (err as { code?: unknown }).code;
      const code = typeof rawCode === 'number'
        ? rawCode
        : (typeof rawCode === 'string' && /^\d+$/.test(rawCode.trim())
          ? Number(rawCode.trim())
          : (typeof rawCode === 'string' && rawCode ? rawCode : normalized.code));
      if (channel.startsWith('stt.')) {
        log.error(`invoke ${channel} failed`, { stage: 'invoke', code });
      } else if (typeof code === 'string' && isTerminalHubAuthCode(code)) {
        // A dead Hub session is discovered by several parallel calls at once (the
        // settings page fans out), so the same failure repeats within the same
        // second. Key on the code, not the channel: folding every hub channel into
        // one line is the point. Warn rather than error — this needs a re-login,
        // it is not a broken invariant.
        const { emit, suppressed } = throttleLog(`invoke-terminal-auth:${code}`, 60_000);
        if (emit) {
          log.warn('hub invoke failed: session is terminal, further hub failures folded into this line', {
            channel,
            error: normalized.error,
            code,
            suppressed,
          });
        }
      } else {
        log.error(`invoke ${channel} failed`, { error: normalized.error, code });
      }
      const out: {
        ok: false;
        error: string;
        code: string | number;
        marketplaceKind?: string;
        marketplaceId?: string;
        marketplaceName?: string;
        marketplaceReason?: string;
        marketplaceAppUpdateRequired?: boolean;
        marketplaceMinAppVersion?: string;
        marketplaceCurrentAppVersion?: string;
        qualityReport?: unknown;
        promotionReasons?: string[];
        blockRule?: string;
        details?: Record<string, unknown>;
        securityBlocked?: boolean;
        securityUnavailable?: boolean;
        securityOverridable?: boolean;
        securityScan?: unknown;
        securityRuleIds?: string[];
      } = {
        ok: false,
        error: normalized.error,
        code,
      };
      const qualityReport = (err as { qualityReport?: unknown }).qualityReport;
      if (qualityReport) out.qualityReport = qualityReport;
      // 晋升闸门的拦截原因（PromotionBlockedError.reasons）。message 只是把它们
      // 拼成一句内部英文；渲染层要按原因逐条翻译，就必须拿到码本身。
      const promotionReasons = (err as { reasons?: unknown }).reasons;
      if (Array.isArray(promotionReasons) && promotionReasons.every((reason) => typeof reason === 'string')) {
        out.promotionReasons = promotionReasons as string[];
      }
      // 资产准入的具体规则标识：code 只够分类，
      // 界面要能说出"到底哪条规则拦的"。只透传标识串，不透传原因码原文与正文。
      const blockRule = (err as { blockRule?: unknown }).blockRule;
      if (typeof blockRule === 'string' && blockRule) out.blockRule = blockRule;
      const ontologyDetails = ontologyErrorDetails(channel, err);
      if (ontologyDetails) out.details = ontologyDetails;
      const installInfo = marketplace.getMarketplaceInstallErrorInfo(err);
      if (installInfo.kind) {
        out.marketplaceKind = installInfo.kind;
        if (installInfo.id) out.marketplaceId = installInfo.id;
        if (installInfo.name) out.marketplaceName = installInfo.name;
        if (installInfo.reason) out.marketplaceReason = installInfo.reason;
      }
      if (installInfo.appUpdateRequired) {
        out.marketplaceAppUpdateRequired = true;
        out.marketplaceMinAppVersion = installInfo.minAppVersion || '';
        out.marketplaceCurrentAppVersion = installInfo.currentAppVersion || '';
      }
      // Security verdict fields, mirrored so the renderer's risk card can fire.
      // Dropped here by a refactor once before; the card code below it kept
      // reading these fields and silently never matched.
      if (installInfo.securityBlocked === true) out.securityBlocked = true;
      if (installInfo.securityUnavailable === true) out.securityUnavailable = true;
      if (installInfo.securityOverridable === true) out.securityOverridable = true;
      if (installInfo.securityScan) out.securityScan = installInfo.securityScan;
      if (Array.isArray(installInfo.securityRuleIds) && installInfo.securityRuleIds.length) {
        out.securityRuleIds = installInfo.securityRuleIds;
      }
      return out;
    }
  };

  // File objects cannot cross the regular JSON invoke envelope without being
  // copied into base64. Preload resolves only genuine user-selected DOM File
  // objects through Electron `webUtils.getPathForFile` and sends their paths
  // on this private channel; the renderer never receives a raw local path.
  const handleImportLocalFiles = async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender, event.senderFrame)) {
      log.warn('rejected local file import from untrusted renderer');
      return { ok: false, error: 'untrusted ipc sender', code: 'E_IPC_SENDER' };
    }
    if (!request || typeof request !== 'object') {
      return { ok: false, error: 'invalid import request', code: 'E_IPC_REQUEST' };
    }
    try {
      const ctx = await resolveContext(event.sender);
      const assertCurrent = captureBotDesktopScope(ctx.userId);
      const result = await _importLocalFileEntries(request, ctx);
      assertCurrent();
      return { ok: true, ...result };
    } catch (err) {
      const normalized = normalizeAppError(err);
      log.warn('local file import request failed', {
        code: normalized.code,
        error: normalized.error,
      });
      return { ok: false, error: normalized.error, code: normalized.code };
    }
  };
  ipcMain.handle('cogseed.invoke', handleInvoke);

  const handleStreamStart = async (event, request: unknown) => {
    if (!isTrustedIpcSender(event.sender, event.senderFrame)) return;
    const envelope = parseStreamEnvelope(request);
    if (!envelope) return;
    const { requestId, channel, payload } = envelope;
    // 逐 token 的 process 事件每发一条都是一次 IPC 序列化 + 渲染层一次
    // SSE 解析，流式高峰期（~50 事件/秒 × 若干并发流）会淹没主→渲染
    // 通道。把相邻的 process 事件打包成数组一次发送，preload 拆包后
    // 逐个回调 —— 渲染层事件语义与顺序完全不变，只减少消息数。
    // 非 process 事件（message / turn_end / done / error 等结构事件）
    // 立即发送，不引入可感知延迟。
    const pending: unknown[] = [];
    let flushTimer: NodeJS.Timeout | null = null;
    let accountGuard: (() => void) | null = null;
    let abortStream: (() => void) | null = null;
    let accountInvalid = false;
    let deliveryClosed = false;
    const canSendToRenderer = () => {
      if (deliveryClosed || event.sender.isDestroyed() || accountInvalid) return false;
      try { accountGuard?.(); }
      catch {
        accountInvalid = true;
        pending.length = 0;
        abortStream?.();
        return false;
      }
      return true;
    };
    const flushBatch = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (!pending.length) return;
      if (!canSendToRenderer()) { pending.length = 0; return; }
      const batch = pending.splice(0, pending.length);
      event.sender.send(`stream:${requestId}`, batch);
    };
    const out = (ev: unknown) => {
      if (!canSendToRenderer()) return;
      if (ev && typeof ev === 'object' && (ev as { type?: string }).type === 'process') {
        pending.push(ev);
        if (pending.length >= STREAM_BATCH_MAX) {
          flushBatch();
        } else if (!flushTimer) {
          flushTimer = setTimeout(flushBatch, STREAM_BATCH_WINDOW_MS);
        }
        return;
      }
      flushBatch();
      event.sender.send(`stream:${requestId}`, ev);
    };

    const handler = streamHandlers[channel];
    if (!handler) {
      out({ type: 'error', text: `unknown stream channel: ${channel}` });
      out({ type: 'done' });
      return;
    }

    if (activeStreams.has(requestId)) {
      out({ type: 'error', text: 'duplicate stream request id' });
      out({ type: 'done' });
      return;
    }
    const controller = new AbortController();
    const state: StreamState = { cancelled: false, controller, sender: event.sender };
    const detachStream = () => {
      deliveryClosed = true;
      cancelRendererStream(state);
    };
    abortStream = () => cancelRendererStream(state);
    activeStreams.set(requestId, state);
    event.sender.once?.('destroyed', detachStream);
    event.sender.once?.('render-process-gone', detachStream);
    log.info(`streamStart channel=${channel} requestId=${requestId} cid=${payload?.cid || payload?.id || payload?.agent_id || ''}`);
    try {
      const ctx = await resolveContext(event.sender);
      if (state.cancelled || event.sender.isDestroyed()) return;
      const assertLocalAccount = captureSessionAccountGuard(ctx.userId);
      const assertBotAccount = captureBotDesktopScope(ctx.userId);
      accountGuard = () => {
        assertLocalAccount();
        assertBotAccount();
      };
      state.accountGuard = accountGuard;
      for await (const ev of handler(payload || {}, ctx, controller.signal)) {
        if (state.cancelled) break;
        if (ev && ev.type === 'done') continue; // normalize below
        out(ev);
      }
    } catch (err) {
      log.error(`stream ${channel} failed`, { error: (err as Error)?.message || String(err) });
      out({ type: 'error', text: (err as Error).message || String(err) });
    } finally {
      activeStreams.delete(requestId);
      event.sender.removeListener?.('destroyed', detachStream);
      event.sender.removeListener?.('render-process-gone', detachStream);
      log.info(`streamDone channel=${channel} requestId=${requestId} cancelled=${state.cancelled}`);
      if (!accountInvalid) out({ type: 'done' });
      if (accountInvalid) {
        // `out(done)` itself may have just discovered the generation change.
        // The old account stream must not emit further data; only the terminal
        // error/done envelope is sent so the renderer can release its cursor.
        pending.length = 0;
        if (!deliveryClosed && !event.sender.isDestroyed()) {
          event.sender.send(`stream:${requestId}`, { type: 'error', text: 'session account generation changed' });
          event.sender.send(`stream:${requestId}`, { type: 'done' });
        }
      }
      if (flushTimer) clearTimeout(flushTimer);
    }
  };
  ipcMain.on('cogseed.streamStart', handleStreamStart);

  const handleStreamCancel = (event, rawRequestId: unknown) => {
    if (!isTrustedIpcSender(event.sender, event.senderFrame)) return;
    const requestId = parseStreamRequestId(rawRequestId);
    if (!requestId) return;
    const state = activeStreams.get(requestId);
    if (!state) {
      log.warn(`streamCancel: unknown requestId=${requestId}`);
      return;
    }
    if (state.sender !== event.sender) {
      log.warn(`streamCancel: sender mismatch requestId=${requestId}`);
      return;
    }
    if (state.accountGuard) {
      try { state.accountGuard(); }
      catch {
        log.warn(`streamCancel: account generation changed requestId=${requestId}`);
        return;
      }
    }
    log.info(`streamCancel requestId=${requestId}`);
    // Propagate the cancel into the generator's async work — in particular
    // the in-flight LLM HTTP call inside `streamChatWithModel`. Without this
    // the `for await` loop above only breaks on the *next* yield, which can
    // be minutes away while the provider is blocked on network I/O, and the
    // `processing` flag stays pinned until the generator's finally runs.
    cancelRendererStream(state);
  };
  ipcMain.on('cogseed.streamCancel', handleStreamCancel);
}

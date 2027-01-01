/**
 * Filesystem layout for CogSeed.
 *
 * All path constants live here — never hardcode paths elsewhere.
 *
 * Layout (dev and packaged both use this tree; the only platform variation
 * is in `<container>` — see install-data-root.ts):
 *
 *   PC_ROOT/                      ← source + per-install binaries (asar-packed in prod)
 *     bootstrap.cjs package.json node_modules/ test/ docs/
 *     src/
 *       main/                     ← index.ts + preload.js + features/...
 *       renderer/ resources/ core-agent/
 *
 *   <container>/                  ← ~/.cogseed (mac/linux) or <drive>:\.cogseed (Windows, pinned)
 *     data/                       ← WS_ROOT
 *       users.json                ← Local uid registry + current_user_id / dev_current_user_id
 *       window-state.json         ← Last desktop window bounds (machine-local)
 *       logs/                     ← Local logs (rolled daily, global)
 *       venv/                     ← Machine-global dependency envs/caches
 *       local/marketplace/        ← Per-user platform installs reconciled from cloud manifests
 *         agents/<agent_id>/
 *         skills/<skill_id>/
 *       <user_id>/
 *         cloud/                  ← Cloud-sync domain (synced per uid / org / team once accounts are integrated)
 *           chats/  chat_attachments/  sessions/  contexts/  memory/
 *           agents/<agent_id>/  skills/<skill_id>/  meta/<agent_id>/
 *           config/preferences.json
 *         local/                  ← Machine-private domain (never synced)
 *           config/               ← auth-profiles.json + web-search-cache.json
 *           search/               ← contexts / chats inverted idx (agent / skill bodies queried in-memory at request time)
 *           test/                 ← dev-only LLM archive
 *     userWorkSpace/              ← DEFAULT_USER_WORKSPACE (sibling of data/)
 *
 * Runtime overrides:
 *   COGSEED_WORKSPACE_ROOT   point data root elsewhere (set by index.ts to
 *                          `<container>/data`; tests / power users may
 *                          pre-set it to a tmp dir to bypass container
 *                          resolution)
 *   CORE_AGENT_AUTH_DIR    pinned by `activateUser()` to the active user's `<uid>/local/config/`
 */

import * as path from 'node:path';
import * as fs from 'node:fs';
import * as os from 'node:os';

// ── Roots ────────────────────────────────────────────────────────────────
// __dirname = PC/src/main → parents[0]=main, [1]=src, [2]=PC.
export const SRC_ROOT      = path.resolve(__dirname, '..');            // PC/src
export const PC_ROOT       = path.resolve(__dirname, '..', '..');      // PC
export const APP_ROOT      = PC_ROOT;
export const PROJECT_ROOT  = path.resolve(PC_ROOT, '..');              // CogSeed

export function packagedResourcesRoot(): string | null {
  const resourcesPath = (process as unknown as { resourcesPath?: string }).resourcesPath;
  return resourcesPath && !resourcesPath.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`)
    ? resourcesPath
    : null;
}

function packagedResourceDir(name: string): string {
  if (name === 'builtin' && process.env.COGSEED_BUILTIN_ROOT && !packagedResourcesRoot()) {
    return path.resolve(process.env.COGSEED_BUILTIN_ROOT);
  }
  const resourcesRoot = packagedResourcesRoot();
  return resourcesRoot ? path.join(resourcesRoot, name) : path.join(PC_ROOT, 'resources', name);
}

// ── Data root ────────────────────────────────────────────────────────────
// `index.ts` always sets `COGSEED_WORKSPACE_ROOT` before this module loads
// (resolveInstallContainer + one-shot migration runs first). The constant
// is still named WS_ROOT (historical abbreviation of "workspace root" —
// internal TS symbol, not user-facing); the env var likewise keeps its
// old name for stability.
if (!process.env.COGSEED_WORKSPACE_ROOT) {
  throw new Error(
    'paths.ts: COGSEED_WORKSPACE_ROOT not set. index.ts must run resolveInstallContainer + set the env var before importing paths.',
  );
}
export const WS_ROOT = path.resolve(process.env.COGSEED_WORKSPACE_ROOT);

// ── Top-level (machine-global, shared across uids) ───────────────────────
// Machine-local profile registry. Persisted keys remain
// current_user_id/users[].user_id for compatibility. Hosted builds store
// `anonymous` while logged out and the real account uid while logged in.
// Dev builds use dev_current_user_id so they do not overwrite the packaged
// active profile pointer in the shared install-container users.json.
export const USERS_FILE        = path.join(WS_ROOT, 'users.json');
export const WINDOW_STATE_FILE = path.join(WS_ROOT, 'window-state.json');
// Machine-local first-run onboarding marker (shared across uids, NOT
// cloud-synced). Lives next to window-state.json so the first-launch
// walkthrough fires once per device and never re-appears — switching
// account or machine restarts the flow, by product decision.
export const ONBOARDING_STATE_FILE = path.join(WS_ROOT, 'onboarding-state.json');
// Machine-local logs (daily rolling, single global file shared across uids).
export const LOGS_DIR          = path.join(WS_ROOT, 'logs');
// Machine-local dependency environments shared across CogSeed accounts on this
// device. Lives directly under data/ so app updates never overwrite it and
// multiple uids do not redownload the same package wheels.
export const VENV_ROOT         = path.join(WS_ROOT, 'venv');
export const PYTHON_VENV_ROOT  = path.join(VENV_ROOT, 'python');
export const PYTHON_VENV_BIN_DIR = path.join(PYTHON_VENV_ROOT, 'bin');
export const PYTHON_VENV_CACHE_DIR = path.join(PYTHON_VENV_ROOT, 'cache');
export const PYTHON_VENV_UV_CACHE_DIR = path.join(PYTHON_VENV_CACHE_DIR, 'uv');
export const PYTHON_VENV_PIP_CACHE_DIR = path.join(PYTHON_VENV_CACHE_DIR, 'pip');
export const pythonPackageVenvDir = (key: string) =>
  path.join(PYTHON_VENV_ROOT, 'packages', key, '.venv');
export const NODE_VENV_ROOT    = path.join(VENV_ROOT, 'node');
export const NODE_NPM_CACHE_DIR = path.join(NODE_VENV_ROOT, 'cache', 'npm');
export const NODE_NPM_PREFIX_DIR = path.join(NODE_VENV_ROOT, 'prefix');
export const NODE_NPM_GLOBAL_BIN_DIR = process.platform === 'win32'
  ? NODE_NPM_PREFIX_DIR
  : path.join(NODE_NPM_PREFIX_DIR, 'bin');
// Marketplace installs land under `<uid>/local/marketplace/` per machine — see
// `userMarketplace*` helpers below. There is no top-level platform install tree.

// ── Per-user roots ───────────────────────────────────────────────────────
export const userRoot       = (uid: string) => path.join(WS_ROOT, uid);
export const userCloudRoot  = (uid: string) => path.join(userRoot(uid), 'cloud');
export const userLocalRoot  = (uid: string) => path.join(userRoot(uid), 'local');

// A2A 通讯录（MVP）：联系人镜像、申请、往来记录。权威在 Hub（D-1：Hub 内做），
// 这里只做本机缓存与「往来记录只存本机」（D-8 / PRD FR-07）。
export const userContactsFile         = (uid: string) => path.join(userLocalRoot(uid), 'contacts.json');
export const userContactRequestsFile  = (uid: string) => path.join(userLocalRoot(uid), 'contact-requests.json');
export const userContactHistoryFile   = (uid: string) => path.join(userLocalRoot(uid), 'contact-history.jsonl');
export const userContactDeletionFencesFile = (uid: string) => path.join(userLocalRoot(uid), 'contact-deletion-fences.json');
// A2A 请示（D-7）：接收方本人对助理拟回复的裁决，只存本机。
export const userA2AConsultationsFile   = (uid: string) => path.join(userLocalRoot(uid), 'a2a-consultations.json');
// A2A 接待运行台账（AC-04）：受理过的 relay 消息与结果，挡住重复投递与重复运行。
export const userA2AReceptionLedgerFile = (uid: string) => path.join(userLocalRoot(uid), 'a2a-reception-ledger.json');
// A2A 入站暂存（T3.3）：relay 拉到的正文先落盘再校验关系。机器私有，不进同步域。
export const userA2ARelayInboxFile = (uid: string) => path.join(userLocalRoot(uid), 'a2a-relay-inbox.json');

// Creator Mode control-plane data. Cloud stores user-authored drafts, immutable
// versions, state pointers, and audit history; local is reserved for machine-
// private simulation/verification artifacts. Keep every path construction here.
export const userCreatorCloudDir = (uid: string) => path.join(userCloudRoot(assertCreatorPathSegment(uid, 'user id')), 'creator');
export const userCreatorLocalDir = (uid: string) => path.join(userLocalRoot(assertCreatorPathSegment(uid, 'user id')), 'creator');
export const userCreatorDraftsDir = (uid: string) => path.join(userCreatorCloudDir(uid), 'drafts');
export const userCreatorPresetsDir = (uid: string) => path.join(userCreatorCloudDir(uid), 'presets');
export const userCreatorAuditFile = (uid: string) => path.join(userCreatorCloudDir(uid), 'audit.jsonl');
export const userCreatorOperationJournalFile = (uid: string) => path.join(userCreatorCloudDir(uid), 'operations.jsonl');
export const userCreatorAgentBindingsDir = (uid: string) => path.join(userCreatorLocalDir(uid), 'agent-bindings');

function assertCreatorPathSegment(value: string, label: string): string {
  if (!value || value === '.' || value === '..' || value.includes('/') || value.includes('\\') || value.includes('\0')) {
    throw new Error(`invalid creator ${label}`);
  }
  return value;
}

export const userCreatorDraftFile = (uid: string, draftId: string) =>
  path.join(userCreatorDraftsDir(uid), `${assertCreatorPathSegment(draftId, 'draft id')}.json`);
export const userCreatorPresetDir = (uid: string, presetId: string) =>
  path.join(userCreatorPresetsDir(uid), assertCreatorPathSegment(presetId, 'preset id'));
export const userCreatorPresetVersionsDir = (uid: string, presetId: string) =>
  path.join(userCreatorPresetDir(uid, presetId), 'versions');
export const userCreatorPresetVersionFile = (uid: string, presetId: string, version: string) =>
  path.join(userCreatorPresetVersionsDir(uid, presetId), `${assertCreatorPathSegment(version, 'preset version')}.json`);
export const userCreatorPresetStateFile = (uid: string, presetId: string) =>
  path.join(userCreatorPresetDir(uid, presetId), 'state.json');
export const userCreatorAgentBindingFile = (uid: string, presetId: string) =>
  path.join(userCreatorAgentBindingsDir(uid), `${assertCreatorPathSegment(presetId, 'preset id')}.json`);

// ── Cloud-synced per-user ────────────────────────────────────────────────
/** 个人 Bot 的用户私有状态：确认过的规则引用（资产 ID + 确认版本 + 用途）。 */
export const userPersonalBotCloudDir  = (uid: string) => path.join(userCloudRoot(uid), 'personal_bot');
export const userPersonalBotShelfFile = (uid: string) => path.join(userPersonalBotCloudDir(uid), 'assistant-shelf.json');
export const userPersonalBotShelfVisibilityFile = (uid: string) => path.join(userPersonalBotCloudDir(uid), 'assistant-shelf-visibility.json');
export const userPersonalBotRulesFile = (uid: string, agentId: string) =>
  path.join(userPersonalBotCloudDir(uid), 'rules', `${agentId}.json`);

/** P3394 单次委派：父任务、对端、协议任务号与幂等键的绑定（可同步）。 */
export const userPersonalBotDelegationsDir = (uid: string) =>
  path.join(userPersonalBotCloudDir(uid), 'delegations');
export const userPersonalBotDelegationFile = (uid: string, parentTaskId: string) =>
  path.join(userPersonalBotDelegationsDir(uid), `${parentTaskId}.json`);

/** DS-T03 route pin: account-scoped request -> original cid + canonical intent.
 *  This is routing metadata, never execution authority or a second task ledger. */
export const userPersonalBotThreadSubmissionsDir = (uid: string) =>
  path.join(userPersonalBotCloudDir(uid), 'thread-submissions');
export const userPersonalBotThreadSubmissionFile = (uid: string, requestId: string) =>
  path.join(userPersonalBotThreadSubmissionsDir(uid), `${requestId}.json`);

/** Assistant lifecycle gate/tombstone. Cloud-scoped so a deletion follows the
 *  user across devices; the gate is keyed by the stable Agent id. */
export const userAssistantLifecycleDir = (uid: string) =>
  path.join(userPersonalBotCloudDir(uid), 'assistant_lifecycle');
export const userAssistantLifecycleGateFile = (uid: string, agentId: string) =>
  path.join(userAssistantLifecycleDir(uid), `${agentId}.json`);

/** EduSeed 写操作批准文件：宿主在用户确认后签发、runtime 单次消费。
 *  机器本地、短生命周期；目录 0700、文件 0600。 */
export const userEduWriteApprovalsDir = (uid: string) =>
  path.join(userLocalRoot(uid), 'eduseed-write-approvals');

/** 个人 Bot 例程的派发记录：机器本地（换机不继承"这个触发点已经派过"）。 */
export const userPersonalBotLocalDir = (uid: string) => path.join(userLocalRoot(uid), 'personal_bot');
export const userPersonalBotPositionsFile = (uid: string) => path.join(userPersonalBotLocalDir(uid), 'workspace-positions.json');
export const userPersonalBotRoutineRunsFile = (uid: string) =>
  path.join(userPersonalBotLocalDir(uid), 'routine-runs.jsonl');

export const cogseedAgentCloudRoot    = (uid: string) => path.join(userCloudRoot(uid), 'cogseed');
export const cogseedAgentTasksDir     = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'tasks');
export const cogseedAgentTaskEventsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'task-events');
export const cogseedAgentSessionsDir  = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'sessions');
export const cogseedAgentRequestClaimsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'requests');
export const cogseedAgentExecutionRecordsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'execution-records');
export const cogseedAgentConnectorsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'connectors');
export const cogseedAgentConnectorSecretsDir = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'connectors');
export const cogseedAgentKbSourcesDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'kb', 'sources');
export const cogseedAgentKbVectorDir = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'kb', 'vector');
export const cogseedAgentLocalRoot    = (uid: string) => path.join(userLocalRoot(uid), 'cogseed');
export const cogseedAgentWorkerStateDir = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'worker-state');
export const cogseedAgentRecoveryStateFile = (uid: string) => path.join(cogseedAgentWorkerStateDir(uid), 'last-recovery.json');
export const cogseedAgentCoordinationsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'coordinations');
export const cogseedAgentReviewDecisionsDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'review-decisions');
export const cogseedAgentSkillLifecycleDir = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'skill-lifecycle');
// ── 转写纠错词表 / 清理产物（transcript glossary & correction runs）──────
// 词表 = 用户可复核的私人资产 → cloud 域（账号体系落地后可同步）。
// 清理产物（before/after/diff/offset-map）= 机器私有派生物 → local 域，
// 与 archives / spills 同类。
// 目录刻意**不使用点前缀**：KB reconcile 会把磁盘上不存在的索引行删掉，
// 且其 walk 跳过点前缀目录——放隐藏目录等于"写入可检索、重启即消失"。
export const userTranscriptGlossaryDir  = (uid: string) => path.join(cogseedAgentCloudRoot(uid), 'transcript');
export const userTranscriptGlossaryFile = (uid: string) => path.join(userTranscriptGlossaryDir(uid), 'transcript-glossary.json');
export const userTranscriptRunsDir      = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'transcript', 'runs');
export const userTranscriptInteractionDir = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'transcript', 'interactions');
/** 转写文档的场景标签（「仅本场景」作用域的依据）：与词表同域、同属私人资产。 */
export const userTranscriptDocTagsFile  = (uid: string) => path.join(userTranscriptGlossaryDir(uid), 'transcript-doc-tags.json');
/** 本地埋点（方案 §8.2「可选埋点，本地」）：一行一个事件，只追加、不上报。 */
export const userTranscriptMetricsFile  = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'transcript', 'metrics.jsonl');
export const userTranscriptRunDir       = (uid: string, runId: string) => path.join(userTranscriptRunsDir(uid), runId);

// ── 会议引用层（specs/013 · Epic 5，US-501~506）──────────────────────────
// 会议侧记录沿用上表分工：引用是**用户可复核的私人资产**（与词表同域 → cloud 的
// transcript/ 下，见 specs/013 research D2）；指标流水是**机器私有派生物**
// （→ local 的 transcript/ 下，且**不混既有 metrics.jsonl**——既有 readEvents
// 只收 2 种 kind、未知 kind 静默丢弃，混流等于会议事件永远读不到）。
/** 统一文档模型 `MeetingDocRef`（惰性创建，一文档一 `<docKey>.json`）。 */
export const userMeetingDocsDir         = (uid: string) => path.join(userTranscriptGlossaryDir(uid), 'meeting-docs');
/** 会议引用包 `MeetingAssetPack`（纪要/待办双引用的同一份冻结来源）。 */
export const userMeetingRefsDir         = (uid: string) => path.join(userTranscriptGlossaryDir(uid), 'meeting-refs');
/** 会议草稿待办 `MeetingActionDraft`（跨会话/设备续办 → cloud）。 */
export const userMeetingActionDraftsDir = (uid: string) => path.join(userTranscriptGlossaryDir(uid), 'action-drafts');
/** 会议指标事件（append-only、一行一事件；与既有 metrics.jsonl 同目录不混流）。 */
export const userMeetingMetricsFile     = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'transcript', 'meeting-metrics.jsonl');
/** 会议产物沉淀账本（append-only、一行一事件；机器私有派生物，随 meeting-metrics 同域）。
 *  只记相对路径 / 短码 / 标识 / 时间，**不记会议正文**（宪章 §III 数据隔离）。
 *  用途：失败项持久化以支持单项重试；**不是**幂等的权威来源 —— 幂等以「目标是否存在」为准。 */
export const userMeetingPrecipitationLedgerFile = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'transcript', 'meeting-precipitation.jsonl');

// ── 知识库测验（测验面板的本地反馈台账）────────────────────────────────────
/** 「优质内容 / 劣质内容」评分：一行一个事件，只追加、不联网、不上报。 */
export const userKbQuizFeedbackFile     = (uid: string) => path.join(cogseedAgentLocalRoot(uid), 'kb', 'quiz-feedback.jsonl');

export const userChatsDir           = (uid: string) => path.join(userCloudRoot(uid), 'chats');
export const userSkillChatDir       = (uid: string, sid: string) => path.join(userChatsDir(uid), 'skill', sid);
export const userAgentChatDir       = (uid: string, aid: string) => path.join(userChatsDir(uid), 'agent', aid);

// Group-chat per-conversation companion directory tree. `<cid>.jsonl` sits
// at userChatsDir level alongside this directory; this directory holds
// group-level metadata (members/state/plan) plus per-actor visibility slices.
// See features/group_chat/ and CLAUDE.md §5.
export const groupChatDir            = (uid: string, cid: string) => path.join(userChatsDir(uid), cid);
export const groupChatMembersFile    = (uid: string, cid: string) => path.join(groupChatDir(uid, cid), 'members.json');
export const groupChatStateFile      = (uid: string, cid: string) => path.join(groupChatDir(uid, cid), 'state.json');
export const groupChatPlanFile       = (uid: string, cid: string) => path.join(groupChatDir(uid, cid), 'plan.json');
export const groupChatBuilderFlowFile = (uid: string, cid: string) => path.join(groupChatDir(uid, cid), 'builder-flow.json');
export const groupChatVisibilityDir  = (uid: string, cid: string) => path.join(groupChatDir(uid, cid), 'visibility');
export const groupChatVisibilityFile = (uid: string, cid: string, actorId: string) =>
  path.join(groupChatVisibilityDir(uid, cid), `${actorId}.jsonl`);

export const userChatAttachmentsDir = (uid: string) => path.join(userCloudRoot(uid), 'chat_attachments');
export const chatAttachmentDir      = (uid: string, cid: string) => path.join(userChatAttachmentsDir(uid), cid);

// LLM-generated interactive web-app bundles (artifacts). Layout:
// `<uid>/cloud/chat_artifacts/<cid>/<artifactId>/{index.html, ...assets, __cogseed-meta.json}`.
// Served read-only via the `chat-app://` protocol (see index.ts). Cloud-synced
// with the conversation; purged by cid on conversation delete. Kept as a
// separate pool from chat_attachments/ on purpose — attachments are user
// uploads with an extension whitelist that `buildAttachmentManifest` scans to
// feed the model; artifacts are arbitrary directory trees that must not.
export const userChatArtifactsDir = (uid: string) => path.join(userCloudRoot(uid), 'chat_artifacts');
export const chatArtifactCidDir   = (uid: string, cid: string) => path.join(userChatArtifactsDir(uid), cid);
export const artifactDir          = (uid: string, cid: string, artifactId: string) =>
  path.join(chatArtifactCidDir(uid, cid), artifactId);


// core-agent session jsonl (LLM-view). Two regions:
//   cloud/sessions/  — "resumable" kinds: gconv / gmember / skill / agent.
//     The user (or the system on the user's behalf) may continue these
//     conversations later, so the LLM history must cross devices.
//   local/sessions/  — "ephemeral" kinds: extract-img / reflect /
//     memory-extract / anon. One-shot background calls; nobody resumes them,
//     and they're large + worthless to sync. Sessions_sweep GCs by mtime.
// Routing lives in `model/core-agent/session-store.ts::resolveSessionPath`
// and is the single place that decides which side an id lands on.
export const userSessionsDir        = (uid: string) => path.join(userCloudRoot(uid), 'sessions');
export const userSessionFile        = (uid: string, sessionId: string) => path.join(userSessionsDir(uid), `${sessionId}.jsonl`);
export const sessionCloudToolResultsDir = (uid: string, sessionId: string) =>
  path.join(userSessionsDir(uid), `${sessionId}.tool-results`);
export const userLocalSessionsDir   = (uid: string) => path.join(userLocalRoot(uid), 'sessions');
export const userLocalSessionFile   = (uid: string, sessionId: string) => path.join(userLocalSessionsDir(uid), `${sessionId}.jsonl`);

// Long-running external-CLI runs that outlived their turn ("promoted to
// background"). Machine-private like every other local/ domain: a promoted run
// is bound to the machine that owns its child process, so it must never sync.
export const userBackgroundRunsDir  = (uid: string) => path.join(userLocalRoot(uid), 'background_runs');
export const userBackgroundRunFile  = (uid: string, runId: string) =>
  path.join(userBackgroundRunsDir(uid), `${runId.replace(/[^A-Za-z0-9._-]/g, '_')}.json`);

// CogSeed Runtime — machine-private execution boundary. Runtime sessions,
// context mirrors, memory, and run logs stay under local/cogseed_runtime so they
// never sync with CogSeed cloud chats/sessions and cannot be mistaken for
// UI-facing group-chat state.
export const cogseedRuntimeRoot             = (uid: string) => path.join(userLocalRoot(uid), 'cogseed_runtime');
export const cogseedRuntimeSessionsDir      = (uid: string) => path.join(cogseedRuntimeRoot(uid), 'sessions');
export const cogseedRuntimeSessionFile      = (uid: string, sessionId: string) => path.join(cogseedRuntimeSessionsDir(uid), `${sessionId}.jsonl`);
export const cogseedRuntimeSessionToolResultsDir = (uid: string, sessionId: string) =>
  path.join(cogseedRuntimeSessionsDir(uid), `${sessionId}.tool-results`);
export const cogseedRuntimeConversationsDir = (uid: string) => path.join(cogseedRuntimeRoot(uid), 'conversations');
export const cogseedPublishedOutputsDir     = (uid: string) => path.join(cogseedRuntimeRoot(uid), 'published-outputs');
export const cogseedRuntimeMemoryDir        = (uid: string) => path.join(cogseedRuntimeRoot(uid), 'memory');
export const cogseedRuntimeRunsDir          = (uid: string) => path.join(cogseedRuntimeRoot(uid), 'runs');
export const cogseedRuntimeRunDir           = (uid: string, runId: string) => path.join(cogseedRuntimeRunsDir(uid), runId);
export const cogseedRuntimeRunMetaFile      = (uid: string, runId: string) => path.join(cogseedRuntimeRunDir(uid, runId), 'meta.json');
export const cogseedRuntimeRunEventsFile    = (uid: string, runId: string) => path.join(cogseedRuntimeRunDir(uid, runId), 'events.jsonl');

// Human approvals are machine-private execution evidence. They are not
// conversation content and must not sync across devices.
export const userActionApprovalsDir          = (uid: string) => path.join(userLocalRoot(uid), 'action_approvals');
export const actionApprovalAuditFile         = (uid: string) => path.join(userActionApprovalsDir(uid), 'audit.jsonl');

// Curated knowledge base (the "organized" region of the historical
// two-region contexts design).
export const userContextsDir        = (uid: string) => path.join(userCloudRoot(uid), 'contexts');
export const userKbDiscoverFeishuConfigFile = (uid: string) => path.join(userLocalConfigDir(uid), 'kb-discover', 'feishu.json');
// "本体" memory-group storage — a hidden sub-dir of contexts/ so its .md files
// physically live under the Library tree (and therefore get picked up by
// kb_search/kb_read like any other Library file — this is intentional, see
// features/personal_ontology_groups.ts's file header) but the dot-prefix
// keeps them out of listContextsTree/the user-facing Library browser, same
// convention as `.kb/`. Because it's hidden, contexts.ts's own resolvePath
// refuses to touch it (hasHiddenContextPathSegment) — personal_ontology_groups.ts
// owns its own path-safety + atomic-write logic instead of reusing
// writeContextFile/resolveContextFileAbsPath.
// Directory name exported separately: both retrieval walks (search/indexer.ts
// `_scanContexts`, kb_indexer.ts `walk`) whitelist this one dot-dir so the po
// render copies they index survive reconcile (P-r1-99) — single source of
// truth for the name shared by path math and the walk whitelists.
export const ONTOLOGY_GROUPS_DIR_NAME = '.personal_ontology_groups';
export const userOntologyGroupsDir  = (uid: string) => path.join(userContextsDir(uid), ONTOLOGY_GROUPS_DIR_NAME);
// Machine-private mirror of contexts/ — holds derived state that must NOT
// cross devices (currently just the KB vector store; see `userKbDir` below).
// **Why** mirror the cloud structure under local/ instead of an ad-hoc
// `<uid>/local/kb/`: keeps the mental model "everything KB lives under
// .../contexts/.kb/" intact across the cloud/local divide so paths.ts
// stays grep-able and the migration story is symmetric.
export const userLocalContextsDir   = (uid: string) => path.join(userLocalRoot(uid), 'contexts');

// Local vector store for the knowledge base (part of the cloud-sync domain,
// stored in the same directory tree as the text content; on conflict the
// newer mtime wins). The hidden sub-directory `.kb/` keeps it out of the
// contexts user-visible listing (listContextsTree filters dotfiles).
// Runtime WAL/SHM sidecar files are excluded from sync.
// KB vector store: machine-private, NOT cloud-synced (multi-device-sync
// batch 2 decision). Path moved from `<uid>/cloud/contexts/.kb/` (legacy)
// to `<uid>/local/contexts/.kb/` (current). One-shot rename runs from
// `util/migrate-kb-to-local.ts` on activateUser.
export const userKbDir           = (uid: string) => path.join(userLocalContextsDir(uid), '.kb');
export const userKbVectorDbPath  = (uid: string) => path.join(userKbDir(uid), 'vector.db');
export const userKbConfigPath    = (uid: string) => path.join(userKbDir(uid), 'config.json');

// Candidate / approved Math Knowledge Graphs are machine-private because the
// evidence may point at local KB chunks and graph extraction can be personal.
export const userMathGraphDir        = (uid: string) => path.join(userLocalRoot(uid), 'math-graph');
export const userMathGraphDbPath     = (uid: string) => path.join(userMathGraphDir(uid), 'math-graph.db');

// Cross-session memory
export const userMemoryDir   = (uid: string) => path.join(userCloudRoot(uid), 'memory');
export const userMemoryFile  = (uid: string) => path.join(userMemoryDir(uid), 'MEMORY.md'); // shared/project tier
export const userProfileFile = (uid: string) => path.join(userMemoryDir(uid), 'USER.md');
/** USER.md 独立条目迁入个人断言后的标记；存在即停读用户级独立画像。 */
export const userProfileMemoryMigrationMarkerFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'migrations', 'user-profile-memory-to-ontology-v1.json');
/** MEMORY.md 独立条目迁入共享事实断言后的标记。 */
export const userSharedMemoryMigrationMarkerFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'migrations', 'user-shared-memory-to-ontology-v1.json');
/** 元认知文件中已由本体承载的重复用户知识清理标记。 */
export const userMetacognitionMigrationMarkerFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'migrations', 'metacognition-user-knowledge-v1.json');
/** 旧版 JSON 本体（cognition-store.json）迁移到 Markdown-first ONTOLOGY.md 后的标记。 */
export const userOntologyMdMigrationMarkerFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'migrations', 'ontology-md-v1.json');
/** 旧版 KSTAR 4 表复盘 / 待审批候选 / 旧 KSTAR 技能凭证一次性迁移到 BOT 单轨后的标记。 */
export const userKstarEnvelopeCutoverMarkerFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'migrations', 'kstar-envelope-cutover-v1.json');
/** 旧版 `evolutionMode === 'kstar'` 已发布技能版本的防篡改转正凭证。 */
export const userKstarSkillGrandfatherFile = (uid: string) =>
  path.join(userLocalRoot(uid), 'skills', 'kstar-legacy-grandfathered.json');

// Evidence-backed reusable working patterns. This is separate from the terse
// USER.md/MEMORY.md stores and from personal-ontology groups: cognition owns
// review state, evidence, reuse history, and its derived growth stage.
export const userCognitionDir  = (uid: string) => path.join(userCloudRoot(uid), 'cognition');
export const userCognitionFile = (uid: string) => path.join(userCognitionDir(uid), 'assets.json');
export const userSkillReferencesFile = (uid: string) => path.join(userCognitionDir(uid), 'skill-references.json');
/** User-authored ontology graph. Stored separately from formal cognition assets so
 *  entity and relationship edits never copy or mutate the asset source of truth. */
export const userOntologyGraphFile = (uid: string) => path.join(userCognitionDir(uid), 'ontology-graph.json');

/** Guard an agent id used as a single path segment for agent-scoped memory.
 *  The id is bound by the runner to the calling agent (never model-supplied),
 *  but memory paths derive from it, so reject traversal / separators defensively. */
function assertAgentSegment(agentId: string): string {
  if (!agentId || agentId.includes('/') || agentId.includes('\\') || agentId.includes('..') || agentId.includes('\0')) {
    throw new Error(`invalid agent id for memory path: ${JSON.stringify(agentId)}`);
  }
  return agentId;
}
export const agentMemoryDir  = (uid: string, agentId: string) => path.join(userMemoryDir(uid), 'agents', assertAgentSegment(agentId));
export const agentMemoryFile = (uid: string, agentId: string) => path.join(agentMemoryDir(uid, agentId), 'MEMORY.md');

// User-custom agents / skills (business kind = 'custom'; the loader scans
// cloud first). Agents use the directory shape
// `agents/<aid>/{agent.json, meta/, skills/, private_skills/}` — see CLAUDE.md §4 +
// docs/plans/agent-as-directory.md. The spec comes from the user. The old
// meta/ notes and learned skills remain in their original locations. `private_skills/` is an author-controlled publish
// source for agent-bundled skills; it is deliberately separate from the
// self-evolution store.
export const userAgentsDir = (uid: string) => path.join(userCloudRoot(uid), 'agents');
export const userSkillsDir = (uid: string) => path.join(userCloudRoot(uid), 'skills');
/** Markdown-first ontologies: `<uid>/cloud/ontology/<id>/ONTOLOGY.md` + `history/`. */
export const userOntologyDir = (uid: string) => path.join(userCloudRoot(uid), 'ontology');
export const commanderDir = (uid: string) => path.join(userCloudRoot(uid), 'commander');
export const commanderRuntimeStatsFile = (uid: string) => path.join(commanderDir(uid), 'runtime_stats.json');

// Per-user projects (logical group of conversations + bindings + scoped
// workspace). Each project is a self-contained directory:
//   `<pid>/project.json`   metadata (project_id, name, owner_uid, timestamps)
//   `<pid>/bindings.json`  agent/skill ids the project pins (strict scope)
// **No aggregate `_index.json`** — listing scans `projects/*/project.json`.
// **Why:** future server-mediated collaboration adds/removes a project from
// a user's view by writing/removing the per-pid directory; an aggregate
// index would force every membership change to be a multi-file
// transactional update and would conflict on multi-device sync. See
// `features/projects.ts` and `PC/CLAUDE.md` §4 / §5 / §9.
//
// Project-scoped runtime data mirrors the top-level user layout inside the
// project directory. Legacy builds stored project conversations/tasks at the
// top level with only `project_id` on the records; v4 migrates those bytes into
// `projects/<pid>/{chats,sessions,chat_attachments,chat_artifacts,auto_tasks}`
// while keeping cid/session/task ids unchanged.
export const userProjectsDir       = (uid: string) => path.join(userCloudRoot(uid), 'projects');
export const projectDir            = (uid: string, pid: string) => path.join(userProjectsDir(uid), pid);
export const projectMetaFile       = (uid: string, pid: string) => path.join(projectDir(uid, pid), 'project.json');
export const projectBindingsFile   = (uid: string, pid: string) => path.join(projectDir(uid, pid), 'bindings.json');
// 情境空间（原"工作空间"）：per-space JSON under `<uid>/cloud/spaces/`.
// No aggregate `_index.json` — listing scans `spaces/*.json` (same
// no-aggregate rationale as projects).
export const userSpacesDir         = (uid: string) => path.join(userCloudRoot(uid), 'spaces');
export const spaceMetaFile         = (uid: string, sid: string) => path.join(userSpacesDir(uid), `${sid}.json`);
/** 空间内容目录段防护——与 assertProjectSegment 同姿势：空间 id 用作单路径段
 *  前防御性拒绝遍历/分隔符。sid 来自 conv index / IPC（非模型供给），但这些
 *  路径会被写盘。 */
function assertSpaceSegment(sid: string): string {
  if (!sid || sid.includes('/') || sid.includes('\\') || sid.includes('..') || sid.includes('\0')) {
    throw new Error(`invalid space id for space path: ${JSON.stringify(sid)}`);
  }
  return sid;
}
// ── 空间内容目录命名（目录名 = 空间名，`.space-id` 标记绑定归属）──────────
// 目录名跟随空间名（创建/改名时同步，访达/资源管理器里与空间名一致）；真实
// 归属由目录内的 `.space-id` 标记文件绑定。旧数据目录仍以 `<sid>` 命名（无
// 标记）：解析器按标记扫描 + 缓存，扫描不到回退同名 `<sid>` 目录，存量数据
// 无需搬移即可读写，迁移（util/migrate-space-dir.ts）把旧目录改名为空间名。
export const SPACE_DIR_MARKER = '.space-id';

export function isWindowsDeviceName(name: string): boolean {
  return /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i.test(name);
}

/** 目录名净化：非法字符（\/:*?"<>| 与控制字符）→ _、去首尾空白/结尾点号、
 *  Windows 保留名（CON/PRN/AUX/NUL/COM1-9/LPT1-9）前缀 _、按 60 字符截断
 *  （留足 ` (N)` 去重后缀空间）。结果为空回退 space_id。 */
export function sanitizeSpaceDirName(name: string, fallbackSid: string): string {
  let n = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
  if (!n) n = String(fallbackSid || '');
  if (isWindowsDeviceName(n)) n = `_${n}`;
  if (n.length > 60) n = n.slice(0, 60).replace(/[. ]+$/g, '');
  if (!n) n = String(fallbackSid || '');
  return n;
}

const _spaceDirNameCache = new Map<string, string>(); // `${uid}\0${sid}` → 目录名

/** 空间目录创建/改名/删除后失效缓存（spaces.ts 与迁移在变更时调用）。 */
export function invalidateSpaceDirCache(uid: string, sid: string): void {
  _spaceDirNameCache.delete(`${uid}\0${sid}`);
}

function _spaceDirMatchesMarker(dirPath: string, sid: string): boolean {
  try {
    return fs.readFileSync(path.join(dirPath, SPACE_DIR_MARKER), 'utf8').trim() === sid;
  } catch {
    return false;
  }
}

/** 扫描 spaces 根目录，找 `.space-id` 标记匹配 sid 的目录名；找不到返回 null。 */
function _scanSpaceDirName(uid: string, sid: string): string | null {
  const root = userSpacesDir(uid);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    if (_spaceDirMatchesMarker(path.join(root, e.name), sid)) return e.name;
  }
  return null;
}
// 空间化重构（删项目层）：空间内容目录。空间 meta 仍是单文件
// `cloud/spaces/<sid>.json`；空间承载的会话/附件/产物/会话状态放在空间内容
// 目录 `cloud/spaces/<空间名>/`（名字跟随空间名，见上）。列目录扫描
// （spaces._listSpaceIds）只认 `.json` 文件，故内容目录不会被误判为空间实体。
export function spaceContentDir(uid: string, sid: string): string {
  const seg = assertSpaceSegment(sid);
  const key = `${uid}\0${seg}`;
  const cached = _spaceDirNameCache.get(key);
  if (cached !== undefined) return path.join(userSpacesDir(uid), cached);
  const scanned = _scanSpaceDirName(uid, seg);
  const name = scanned !== null ? scanned : seg; // 旧数据回退：无标记 → <sid> 目录
  _spaceDirNameCache.set(key, name);
  return path.join(userSpacesDir(uid), name);
}
export const spaceChatsDir              = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'chats');
export const spaceChatIndexFile         = (uid: string, sid: string) => path.join(spaceChatsDir(uid, sid), '_index.json');
export const spaceChatJsonlFile         = (uid: string, sid: string, cid: string) => path.join(spaceChatsDir(uid, sid), `${cid}.jsonl`);
export const spaceGroupChatDir          = (uid: string, sid: string, cid: string) => path.join(spaceChatsDir(uid, sid), cid);
export const spaceGroupChatMembersFile  = (uid: string, sid: string, cid: string) => path.join(spaceGroupChatDir(uid, sid, cid), 'members.json');
export const spaceGroupChatStateFile    = (uid: string, sid: string, cid: string) => path.join(spaceGroupChatDir(uid, sid, cid), 'state.json');
export const spaceGroupChatPlanFile     = (uid: string, sid: string, cid: string) => path.join(spaceGroupChatDir(uid, sid, cid), 'plan.json');
export const spaceGroupChatVisibilityDir = (uid: string, sid: string, cid: string) =>
  path.join(spaceGroupChatDir(uid, sid, cid), 'visibility');
// 空间级跨会话记忆（cross_session_memory 的 `space` tier）——原项目级
// `projects/<pid>/MEMORY.md` 挂空间后的新落点。放在空间内容目录下，随空间
// 数据同生共死；旧项目文件仅作读侧兼容回退（见 features/memory.ts）。
export const spaceMemoryFile            = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'MEMORY.md');
export const spaceGroupChatVisibilityFile = (uid: string, sid: string, cid: string, actorId: string) =>
  path.join(spaceGroupChatVisibilityDir(uid, sid, cid), `${actorId}.jsonl`);
export const spaceSessionsDir           = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'sessions');
export const spaceSessionFile           = (uid: string, sid: string, sessionId: string) => path.join(spaceSessionsDir(uid, sid), `${sessionId}.jsonl`);
export const spaceSessionCloudToolResultsDir = (uid: string, sid: string, sessionId: string) =>
  path.join(spaceSessionsDir(uid, sid), `${sessionId}.tool-results`);
export const spaceChatAttachmentsDir    = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'chat_attachments');
export const spaceChatAttachmentDir     = (uid: string, sid: string, cid: string) => path.join(spaceChatAttachmentsDir(uid, sid), cid);
export const spaceChatArtifactsDir      = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'chat_artifacts');
export const spaceChatArtifactCidDir    = (uid: string, sid: string, cid: string) => path.join(spaceChatArtifactsDir(uid, sid), cid);
export const spaceArtifactDir           = (uid: string, sid: string, cid: string, artifactId: string) =>
  path.join(spaceChatArtifactCidDir(uid, sid, cid), artifactId);
/** 空间工作区（会话 AI 产出文件按空间分开存放）：`<spaces>/<sid>/workspace/<slug>`。
 *  空间化重构：空间会话的工作目录进各自空间目录，不再全堆在 userWorkSpace。 */
export const spaceWorkspaceDir          = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'workspace');
// 空间文件树（原项目文件树 project_files.ts 挂空间）。源文件属空间而非单会话，
// 空间内每个会话都能拿到文件列表 + 只读访问。路径 `spaces/<sid>/contexts/`。
export const spaceContextsDir           = (uid: string, sid: string) => path.join(spaceContentDir(uid, sid), 'contexts');
export const spaceFilesDir              = (uid: string, sid: string) => spaceContextsDir(uid, sid);
// 空间库索引（原项目库索引挂空间）：源文件 `spaces/<sid>/contexts/`，派生向量库
// 机器本地 `local/spaces/<sid>/contexts/.kb/`，与全局 Library/KB 设计对齐。
export const spaceLocalDir              = (uid: string, sid: string) => path.join(userLocalRoot(uid), 'spaces', sid);
export const spaceLibraryVectorDbPath   = (uid: string, sid: string) => path.join(spaceLocalDir(uid, sid), 'contexts', '.kb', 'vector.db');
/** Guard a project id used as a single path segment for project-scoped
 *  instructions/memory. The pid comes from the conv index / IPC (never
 *  model-supplied), but these paths are written to, so reject traversal /
 *  separators defensively — same posture as `assertAgentSegment` below. */
function assertProjectSegment(pid: string): string {
  if (!pid || pid.includes('/') || pid.includes('\\') || pid.includes('..') || pid.includes('\0')) {
    throw new Error(`invalid project id for project path: ${JSON.stringify(pid)}`);
  }
  return pid;
}
// User-authored per-project instructions (agent-readonly; edited in the
// project settings UI, injected into every session of the project).
// Read/write goes through features/projects.ts.
export const projectInstructionsFile = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'COGSEED.md');
// Project-scoped cross-session memory (`project` tier of cross_session_memory).
// Inside the project dir so it lives/dies/syncs with the project.
export const projectMemoryFile       = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'MEMORY.md');
export const projectChatsDir           = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'chats');
export const projectChatIndexFile      = (uid: string, pid: string) => path.join(projectChatsDir(uid, pid), '_index.json');
export const projectChatJsonlFile      = (uid: string, pid: string, cid: string) => path.join(projectChatsDir(uid, pid), `${cid}.jsonl`);
export const projectGroupChatDir       = (uid: string, pid: string, cid: string) => path.join(projectChatsDir(uid, pid), cid);
export const projectGroupChatMembersFile = (uid: string, pid: string, cid: string) => path.join(projectGroupChatDir(uid, pid, cid), 'members.json');
export const projectGroupChatStateFile = (uid: string, pid: string, cid: string) => path.join(projectGroupChatDir(uid, pid, cid), 'state.json');
export const projectGroupChatPlanFile  = (uid: string, pid: string, cid: string) => path.join(projectGroupChatDir(uid, pid, cid), 'plan.json');
export const projectGroupChatVisibilityDir = (uid: string, pid: string, cid: string) =>
  path.join(projectGroupChatDir(uid, pid, cid), 'visibility');
export const projectGroupChatVisibilityFile = (uid: string, pid: string, cid: string, actorId: string) =>
  path.join(projectGroupChatVisibilityDir(uid, pid, cid), `${actorId}.jsonl`);

export const projectSessionsDir        = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'sessions');
export const projectSessionFile        = (uid: string, pid: string, sessionId: string) => path.join(projectSessionsDir(uid, pid), `${sessionId}.jsonl`);
export const projectSessionCloudToolResultsDir = (uid: string, pid: string, sessionId: string) =>
  path.join(projectSessionsDir(uid, pid), `${sessionId}.tool-results`);

export const projectChatAttachmentsDir = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'chat_attachments');
export const projectChatAttachmentDir  = (uid: string, pid: string, cid: string) => path.join(projectChatAttachmentsDir(uid, pid), cid);
export const projectChatArtifactsDir   = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'chat_artifacts');
export const projectChatArtifactCidDir = (uid: string, pid: string, cid: string) => path.join(projectChatArtifactsDir(uid, pid), cid);
export const projectArtifactDir        = (uid: string, pid: string, cid: string, artifactId: string) =>
  path.join(projectChatArtifactCidDir(uid, pid, cid), artifactId);

export const projectContextsDir        = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'contexts');
// Compatibility name for project Library callers. Physical v4 layout uses
// `contexts/`, matching the top-level Library domain.
export const projectFilesDir           = (uid: string, pid: string) => projectContextsDir(uid, pid);
// Legacy project Library source from v3 and earlier. Only migration/fallback
// paths should read this; new writes use projectFilesDir()/contexts/.
export const projectLegacyFilesDir     = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'files');
export const projectLocalDir        = (uid: string, pid: string) => path.join(userLocalRoot(uid), 'projects', pid);
export const projectLibraryVectorDbPath = (uid: string, pid: string) => path.join(projectLocalDir(uid, pid), 'contexts', '.kb', 'vector.db');
export const agentDir            = (uid: string, agentId: string) => path.join(userAgentsDir(uid), agentId || '_default');
export const agentDefinitionFile = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'agent.json');
export const userAgentMemoryDir  = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'memory');
export const userAgentMemoryFile = (uid: string, agentId: string) => path.join(userAgentMemoryDir(uid, agentId), 'MEMORY.md');
export const agentRuntimeStatsFile = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'runtime_stats.json');

// Legacy self-assessment files stay in place for account and layout migration.
export const agentMetaDir        = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'meta');
export const agentCompetenceFile = (uid: string, agentId: string) => path.join(agentMetaDir(uid, agentId), 'COMPETENCE.md');
export const agentStrategiesFile = (uid: string, agentId: string) => path.join(agentMetaDir(uid, agentId), 'LEARNING_STRATEGIES.md');

// Agent self-evolved skill store (System B — written by core-agent's SkillStore;
// `skill_manage` tool creates / patches / deletes). **Visible only to the owning
// agent**; not included in the SkillLoader's `## Available skills` system prompt
// block; other agents / commander cannot see it. See CLAUDE.md §6 (dual system
// boundary).
export const agentEvolvedSkillsDir = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'skills');
export const agentPrivateSkillsDir = (uid: string, agentId: string) => path.join(agentDir(uid, agentId), 'private_skills');

// Cross-device user preferences (language, etc.)
export const userCloudConfigDir  = (uid: string) => path.join(userCloudRoot(uid), 'config');
export const userPreferencesFile = (uid: string) => path.join(userCloudConfigDir(uid), 'preferences.json');
// Per-user enable/disable config (agents + skills). Schema in features/component_enabled.ts.
// Same dir + cloud-sync policy as preferences.json; only `false` is stored.
export const userComponentEnabledFile = (uid: string) => path.join(userCloudConfigDir(uid), 'component-enabled.json');
// Per-user local-execution permission mode. Synced intentionally: this is the
// user's account-level safety posture, unlike granted-roots which contain
// machine-specific absolute paths and stay local-only.
export const userPermissionsFile = (uid: string) => path.join(userCloudConfigDir(uid), 'permissions.json');
// Per-user local overrides for built-in provider presets (model window / max
// output). Synced like the other cloud config: a window cap is a property of
// the user's account, not of this machine. Schema in features/model_overrides.ts.
export const userModelOverridesFile = (uid: string) => path.join(userCloudConfigDir(uid), 'model-overrides.json');

// Packaged builtin resources. Source files ship with the app under
// `resources/builtin/` (extraResources in packaged builds); startup/login
// mirrors the relevant pieces into per-user runtime roots.
export const packagedBuiltinDir = () => packagedResourceDir('builtin');

/**
 * Root of the packaged security guardrail components (`resources/guardrail`).
 *
 * Kept separate from `packagedBuiltinDir` because guardrail content is a system
 * component, not a user-facing asset: per the security spec it must never appear
 * in the skill catalog, the capability market, or the cognition tree, and users
 * cannot disable it. Housing it under `builtin/` would put it one directory
 * scan away from being enumerated as an installable skill.
 */
export const packagedGuardrailDir = () => packagedResourceDir('guardrail');
export const packagedBuiltinMarketplaceDir = () => path.join(packagedBuiltinDir(), 'marketplace');
export const packagedBuiltinMarketplaceAgentsDir = () => path.join(packagedBuiltinMarketplaceDir(), 'agents');
export const packagedBuiltinMarketplaceSkillsDir = () => path.join(packagedBuiltinMarketplaceDir(), 'skills');

/**
 * Product-bundled external packages (`resources/builtin-packages/`).
 * Startup seeds them into the per-user packages tree (see
 * `features/builtin_packages.ts`); the installer CLI stays the single
 * writer of the packages registry. Kept outside `builtin/` so the
 * marketplace content-tree manifest/hash never covers these trees.
 */
export const packagedBuiltinPackagesDir = () => packagedResourceDir('builtin-packages');

// Official, read-only Knowledge Base packages surfaced by Discover. These are
// product content rather than marketplace installs and are imported into a
// user's contexts directory only after an explicit user action.
export const packagedDiscoverCatalogDir = () => packagedResourceDir('discovery-catalog');

// Hidden system skills (product protocols, not user skills). Source files ship
// with the app under `resources/builtin/system/skills/`; startup mirrors them
// here so model file tools can read a stable per-user data-root path.
// Local-only: never cloud-synced, never shown in the Skills UI, never editable.
export const packagedSystemSkillsDir = () => path.join(packagedBuiltinDir(), 'system', 'skills');
export const packagedSystemSkillsManifestFile = () => path.join(packagedSystemSkillsDir(), '_system.json');
export const userSystemDir = (uid: string) => path.join(userLocalRoot(uid), 'system');
export const userSystemSkillsDir = (uid: string) => path.join(userSystemDir(uid), 'skills');
export const userSystemSkillDir = (uid: string, id: string) => path.join(userSystemSkillsDir(uid), id);
export const userSystemSkillsManifestFile = (uid: string) => path.join(userSystemSkillsDir(uid), '_system.json');

// Per-user auto tasks (sidebar "Automation" tab). Global tasks live at
// `<uid>/cloud/auto_tasks/<task_id>/`; project tasks mirror that layout at
// `<uid>/cloud/projects/<pid>/auto_tasks/<task_id>/`:
//
//   <task_id>/
//     config.json    spec (schedule / recipient / skill / connector / ...)
//     attachments/   files attached to the task — copied into the new
//                    conversation's chat_attachments dir on fire
//
// Co-locating config + attachments under one dir means: deletion = rm -rf,
// cloud sync ships per-task bytes (no global file bottleneck), and the
// listing operation is a single directory scan + per-task config read.
// See features/auto_tasks.ts.
export const userAutoTasksDir = (uid: string) => path.join(userCloudRoot(uid), 'auto_tasks');
export const autoTaskDir = (uid: string, taskId: string) => path.join(userAutoTasksDir(uid), taskId);
export const autoTaskConfigFile = (uid: string, taskId: string) => path.join(autoTaskDir(uid, taskId), 'config.json');
export const autoTaskAttachmentsDir = (uid: string, taskId: string) => path.join(autoTaskDir(uid, taskId), 'attachments');
export const projectAutoTasksDir = (uid: string, pid: string) => path.join(projectDir(uid, assertProjectSegment(pid)), 'auto_tasks');
export const projectAutoTaskDir = (uid: string, pid: string, taskId: string) => path.join(projectAutoTasksDir(uid, pid), taskId);
export const projectAutoTaskConfigFile = (uid: string, pid: string, taskId: string) => path.join(projectAutoTaskDir(uid, pid, taskId), 'config.json');
export const projectAutoTaskAttachmentsDir = (uid: string, pid: string, taskId: string) =>
  path.join(projectAutoTaskDir(uid, pid, taskId), 'attachments');
// Connector registry: installed MCP server instances + cached tool schemas + OAuth grants
// (local-secret encrypted with the active CogSeed account's OAuth user_id as owner — see
// `features/connectors/registry.ts`). Cloud-synced as of 2026-05-15 so a user authorizing on
// one device sees the same connectors on another. **Secret owner:** OAuth user_id (not local uid)
// so any device logged into the same CogSeed account can decrypt; the open-source build / not-logged-in
// users fall back to local uid (the file then sits in cloud/config/ but doesn't actually
// sync — sync engine is inactive without an account).
export const userConnectorsConfigFile = (uid: string) => path.join(userCloudConfigDir(uid), 'connectors.json');

// ── Local-only per-user (never synced) ───────────────────────────────────

// Local credentials + provider cache: CORE_AGENT_AUTH_DIR is pinned here by
// activateUser(); both core-agent's auth store and the web-search provider
// cache land in this same directory.
export const userLocalConfigDir   = (uid: string) => path.join(userLocalRoot(uid), 'config');
export const userLastPersonalBotFile = (uid: string) => path.join(userLocalConfigDir(uid), 'last-personal-bot.json');
/** 工作空间持久化元数据表目录（列表查询的本地缓存；纯派生数据，可整表丢弃）。 */
export const workspaceMetaDir     = (uid: string) => path.join(userLocalRoot(uid), 'workspace');
/** 元数据表分区文件（spaces/conversations/artifacts/fileTrees 各一个，互不拖累）。 */
export const workspaceMetaSectionFile = (uid: string, section: string) => path.join(workspaceMetaDir(uid), `meta-${section}.json`);
export const userAuthProfilesFile = (uid: string) => path.join(userLocalConfigDir(uid), 'auth-profiles.json');
export const userWebSearchCache   = (uid: string) => path.join(userLocalConfigDir(uid), 'web-search-cache.json');
export const userDevtoolsFile     = (uid: string) => path.join(userLocalConfigDir(uid), 'devtools.json');
// Update-check state is machine-private: reminder throttle, skipped versions,
// and the downloaded installer path must never sync across devices.
export const userUpdaterStateFile = (uid: string) => path.join(userLocalConfigDir(uid), 'updater.json');
// Downloaded installers land under local/updates/ (machine-private, cache-like
// content; re-downloadable at any time).
export const userUpdaterDownloadsDir = (uid: string) => path.join(userLocalRoot(uid), 'updates');
// Compact crash-recovery journal. Keeping this local avoids syncing transient
// process state and lets startup inspect only conversations that were running.
export const userRunningConversationsFile = (uid: string) =>
  path.join(userLocalConfigDir(uid), 'running-conversations.json');
// Last-known-good product control-plane config fetched from the Server.
// Local cache only; Server JSON is the authority.
export const userRemoteConfigFile = (uid: string) => path.join(userLocalConfigDir(uid), 'remote-config.json');
// Machine-local defaults for external coding agents. Values are absolute
// project directories, so they must not sync across devices.
export const userAgentRuntimeConfigFile = (uid: string) => path.join(userLocalConfigDir(uid), 'agent-runtime.json');
// Semantica/Jev credentials are machine-private. Non-secret feature settings
// live in preferences.json; this file contains only an encrypted secret blob.
export const userSemanticaSecretsFile = (uid: string) => path.join(userLocalConfigDir(uid), 'semantica-secrets.json');
// Messaging gateway state is deliberately machine-private. Platform account ids,
// conversation bindings, delivery receipts, and encrypted bot credentials must not
// enter cloud sync or the user-visible conversation/session identifiers.
export const userMessagingConfigFile = (uid: string) => path.join(userLocalConfigDir(uid), 'messaging.json');
export const userMessagingBindingsFile = (uid: string) => path.join(userLocalConfigDir(uid), 'messaging-bindings.json');
export const userMessagingInboundLedgerFile = (uid: string) => path.join(userLocalConfigDir(uid), 'messaging-inbound.json');
export const userMessagingDeliveryLedgerFile = (uid: string) => path.join(userLocalConfigDir(uid), 'messaging-delivery.json');
export const userTouchpointLedgerFile = (uid: string) => path.join(userLocalConfigDir(uid), 'touchpoints-ledger.json');
// Wechat iLink dynamic state (cursor + context tokens) is machine-private
// and encrypted in place; never synced.
export const userMessagingWeChatStateFile = (uid: string) => path.join(userLocalConfigDir(uid), 'messaging-wechat-state.json');

// Local search index (derived data, self-healing via reconcile, never synced).
// Only the main conversation + knowledge base get a persistent inverted
// index; agents / skills themselves are searched in-memory via listAgents /
// listSkills (small datasets — switching UI language doesn't require an
// index rebuild).
export const userSearchDir           = (uid: string) => path.join(userLocalRoot(uid), 'search');
export const userContextsIndexPath   = (uid: string) => path.join(userSearchDir(uid), 'contexts.idx.json');
export const userChatsIndexPath      = (uid: string) => path.join(userSearchDir(uid), 'chats.idx.json');

// Dev-only LLM-call archive (features/devtools.ts + model/core-agent/client.ts).
export const userTestDir = (uid: string) => path.join(userLocalRoot(uid), 'test');

// Machine-local spill copy for oversized CLI/local-agent tool output. Core
// agent resumable sessions use `sessionCloudToolResultsDir()` instead so the
// persisted-output refs travel with `cloud/sessions/<sid>.jsonl`.
export const userToolResultsDir = (uid: string) => path.join(userLocalRoot(uid), 'tool-results');
export const sessionToolResultsDir = (uid: string, sessionId: string) =>
  path.join(userToolResultsDir(uid), sessionId);

// On-demand preprocessing cache for workspace / external path files
// (features/file_indexer.ts). The subdirectory name is
// sha1(absPath).slice(0,16); each entry contains four kinds of artifacts:
// meta.json, chunk.NNN.md, image.jpg, and processed.<taskHash>.md.
// Never synced — the source paths are local-absolute.
export const userFileCacheDir = (uid: string) => path.join(userLocalRoot(uid), 'file_cache');

// ── Cache umbrella ─────────────────────────────────────────────────────
// `<uid>/local/cache/<bucket>/` is the convention for **user-clearable**
// caches: anything dropped here is fair game for the "clear cache" UI
// button. features/cache_clearable.ts enumerates the buckets and exposes
// clearBucket / clearAll. Distinct from `local/config/` (user prefs;
// untouched) and `local/biz/` (server-source business data; refreshable
// but not user-clearable).
export const userLocalCacheDir = (uid: string) => path.join(userLocalRoot(uid), 'cache');
export const localCacheBucketDir = (uid: string, bucket: string) =>
  path.join(userLocalCacheDir(uid), bucket);
export const userAgentCatalogCacheFile = (uid: string) =>
  path.join(localCacheBucketDir(uid, 'catalogs'), 'agents.json');
export const userSkillCatalogCacheFile = (uid: string) =>
  path.join(localCacheBucketDir(uid, 'catalogs'), 'skills.json');

// ── Business data ──────────────────────────────────────────────────────
// `<uid>/local/biz/` holds server-sourced reference data the client mirrors
// locally (e.g. marketplace.json carrying the category registry with a 24h
// TTL). Not user prefs (=> not in config/) and not throwaway cache
// (=> not in cache/) — losing it forces a re-fetch but is otherwise safe.
export const userLocalBizDir = (uid: string) => path.join(userLocalRoot(uid), 'biz');
export const marketplaceBizFile = (uid: string) =>
  path.join(userLocalBizDir(uid), 'marketplace.json');
export const marketplaceReconcileStateFile = (uid: string) =>
  path.join(userLocalBizDir(uid), 'marketplace-reconcile.json');

// ── Marketplace content cache (`<uid>/local/cache/marketplace/`) ────────
// Mirror of agent.json / skill bundle content fetched from the server, used
// to render the detail page without re-hitting the network on every visit
// and to short-circuit install when the same version is already on disk.
// Lives under cache/ (the "clearable" umbrella above) — losing it just
// triggers a re-fetch.
export const marketplaceCacheDir       = (uid: string) => localCacheBucketDir(uid, 'marketplace');
export const marketplaceCacheAgentsDir = (uid: string) => path.join(marketplaceCacheDir(uid), 'agents');
export const marketplaceCacheSkillsDir = (uid: string) => path.join(marketplaceCacheDir(uid), 'skills');
export const marketplaceCacheAgentDir  = (uid: string, id: string) =>
  path.join(marketplaceCacheAgentsDir(uid), id);
export const marketplaceCacheSkillDir  = (uid: string, id: string) =>
  path.join(marketplaceCacheSkillsDir(uid), id);
// Marketplace listing-grid cache: single JSON file storing the last `/list` response per
// (kind, category, q) key. Read at openMarketplace to render instantly; written on each
// fresh response. Under `cache/` umbrella so a "clear cache" wipe drops it.
export const marketplaceListingsCacheFile = (uid: string) =>
  path.join(marketplaceCacheDir(uid), 'listings.json');
// Marker dropped at the end of a successful default-install seed pass. Decoupled from
// `installs.json` (which gets mutated row-by-row during seed; a mid-write crash leaves a
// partial manifest). Presence of THIS file = "the entire seed completed at least once" —
// next launch skips seed; absence = "seed never finished, retry on next launch (add*Install
// is idempotent so re-runs are safe)". Under cloud/ so cross-device sync propagates "seeded
// already" once any device finishes the seed.
export const marketplaceDefaultsSeededFile = (uid: string) =>
  path.join(userMarketplaceDirCloud(uid), '.default-seeded.json');

// ── Marketplace install target (`<uid>/local/marketplace/`) ─────────────
// **Where actually-installed content lives on this machine.** Distinct from the cache above:
// cache holds anything the user has viewed; this holds anything the user has installed.
// Per-user and per-machine — multi-device install state is reconciled via the cloud-synced
// `installs.json` manifest below: each machine sees the same list of installed ids/urls and
// fetches whichever local copies are missing on startup (`features/marketplace_reconcile.ts`).
// Listed by `features/{agents,skills}.ts::list*` alongside cloud/{agents,skills}/ so installed
// items show under the "Platform" group in the UI.
export const userMarketplaceDir        = (uid: string) => path.join(userLocalRoot(uid), 'marketplace');
export const userMarketplaceAgentsDir  = (uid: string) => path.join(userMarketplaceDir(uid), 'agents');
export const userMarketplaceSkillsDir  = (uid: string) => path.join(userMarketplaceDir(uid), 'skills');
export const userMarketplaceAgentDir   = (uid: string, id: string) =>
  path.join(userMarketplaceAgentsDir(uid), id);
export const userMarketplaceAgentSkillsDir = (uid: string, id: string) =>
  path.join(userMarketplaceAgentDir(uid, id), 'skills');
export const userMarketplaceSkillDir   = (uid: string, id: string) =>
  path.join(userMarketplaceSkillsDir(uid), id);

// ── Hub immutable version copies (`<uid>/local/marketplace/versions/`) ──
// **A second tree, deliberately separate from `skills/` above.** `skills/<content_id>/` is the
// one version the user currently sees; `versions/<content_id>/<version>/` holds copies that a
// still-running Task has pinned. Keeping them apart is what lets a pinned run keep reading the
// version it started on while the current install moves ahead (specs/010, route C).
// Unrelated to the authoring-flow version envelope under `cloud/skills/versions/`.
export const userMarketplaceVersionsDir = (uid: string) =>
  path.join(userMarketplaceDir(uid), 'versions');
export const userMarketplaceContentVersionsDir = (uid: string, contentId: string) =>
  path.join(userMarketplaceVersionsDir(uid), contentId);
export const userMarketplaceVersionDir = (uid: string, contentId: string, version: string) =>
  path.join(userMarketplaceContentVersionsDir(uid, contentId), version);
export const userMarketplaceVersionTreeDir = (uid: string, contentId: string, version: string) =>
  path.join(userMarketplaceVersionDir(uid, contentId, version), 'tree');
export const userMarketplaceVersionMetaFile = (uid: string, contentId: string, version: string) =>
  path.join(userMarketplaceVersionDir(uid, contentId, version), 'meta.json');

// ── Fork-to-custom intent journal (specs/010 FR-055) ──────────────────────
// Written BEFORE the official copy is uninstalled and cleared only once the custom copy exists.
// It records **intent only** — never content — so the frozen order (uninstall, then copy) is
// untouched while a crash in the gap between them stays recoverable: boot recovery finds the
// journal, sees the version copy is still there, and finishes the fork instead of leaving the
// user with neither copy. Dot-prefixed so it can never be mistaken for a content dir.
export const userMarketplaceForkIntentFile = (uid: string, contentId: string) =>
  path.join(userMarketplaceDir(uid), `.fork-intent-${contentId}.json`);

// ── Marketplace install manifest (cloud-synced) ────────────────────────
// `<uid>/cloud/marketplace/installs.json` — the only marketplace state that crosses devices.
// Format: { version, agents:[{id, version, published_at, agent_json_url, installed_at}],
// skills:[{id, version, published_at, bundle_url, installed_at}] }. Used by
// `features/marketplace_reconcile.ts` to fetch missing content into `local/marketplace/`
// at startup. Touched by `features/marketplace_installs.ts` (single-writer for the file).
export const userMarketplaceDirCloud   = (uid: string) => path.join(userCloudRoot(uid), 'marketplace');
export const userMarketplaceInstallsFile = (uid: string) =>
  path.join(userMarketplaceDirCloud(uid), 'installs.json');

// Run-history root for local CLI agent dispatches
// (features/local_agents/runner.ts). One subdirectory per dispatch:
// <uid>/local/file_cache/local-agent-runs/<runId>/{meta.json,
// prompt.txt, events.jsonl, output.txt}. Lives under file_cache so the
// existing local-domain GC sweep covers it (7-day default per plan).
export const userLocalAgentRunsDir = (uid: string) =>
  path.join(userFileCacheDir(uid), 'local-agent-runs');
export const localAgentRunDir = (uid: string, runId: string) =>
  path.join(userLocalAgentRunsDir(uid), runId);

// CLI agent session bindings (features/local_agents/sessions.ts) —
// per-conversation map `{aid → {cli, sessionId}}` so the next dispatch
// can `--resume` through the CLI's own conversation memory.
// Lives under `local/` (NOT cloud-synced) because the session id
// references claude's machine-local session files (`~/.claude/...`)
// which aren't valid on a different device.
export const userLocalCliSessionsDir = (uid: string) =>
  path.join(userLocalRoot(uid), 'cli-sessions');
export const localCliSessionsFile = (uid: string, cid: string) =>
  path.join(userLocalCliSessionsDir(uid), `${cid}.json`);

// ── External packages (machine-private, verbatim third-party repos) ─────
// `<uid>/local/packages/<name>/` hosts a cloned open-source repo UNMODIFIED
// (including node_modules when consented — Python venvs live under top-level
// data/venv so they can be reused across CogSeed accounts on this device).
// Package metadata lives OUTSIDE the package dirs in the
// sidecar `_registry.json` so `git pull` updates never conflict with CogSeed
// bookkeeping. The registry is written only by `bin/cogseed-pkg.cjs` (the
// bash-driven installer CLI); main-process code reads it via
// `features/packages.ts`. Marketplace reconcile must never touch this tree.
// `.bin/` holds generated shims for CLI-shaped packages; it is injected into
// the bash tool PATH (see `model/core-agent/client.ts`).
// See docs/plans/open-ecosystem-architecture.md §A.
export const userPackagesDir          = (uid: string) => path.join(userLocalRoot(uid), 'packages');
export const userPackageDir           = (uid: string, name: string) => path.join(userPackagesDir(uid), name);
export const userPackagesRegistryFile = (uid: string) => path.join(userPackagesDir(uid), '_registry.json');
export const userPackagesBinDir       = (uid: string) => path.join(userPackagesDir(uid), '.bin');

// ── CLI-package companion skills (machine-private, main+CLI-owned) ──────
// `<uid>/local/package_skills/<pkg>/SKILL.md` is an auto-authored usage skill
// that teaches the commander how to drive a CLI-only external package. It is
// kept OUTSIDE the verbatim `local/packages/<pkg>/` tree (which cogseed-pkg.cjs
// never writes CogSeed files into) and OUTSIDE cloud/ (so a machine-specific CLI
// wrapper never syncs to a device where the package is not installed). Written
// out-of-process by `bin/cogseed-pkg.cjs skill-write`; read in main via
// `features/package_skills.ts`. Lifecycle is keyed to the package by dir name.
export const userPackageSkillsDir = (uid: string) => path.join(userLocalRoot(uid), 'package_skills');
export const userPackageSkillDir  = (uid: string, name: string) => path.join(userPackageSkillsDir(uid), name);

// ── Plugin UI runtime config (machine-private, main+UI-owned) ───────────
// `<uid>/local/packages/.secrets/<pkg>.json` holds a plugin-provided-UI
// runtime's credentials (e.g. EDUSEED_* platform keys). Kept OUTSIDE the
// verbatim package tree (cogseed-pkg.cjs must never read/write it) and
// OUTSIDE cloud/ (keys are machine-private). Written only by
// `features/plugin_ui.ts`; the renderer may only see a masked flag.
export const userPackageSecretsDir = (uid: string) => path.join(userPackagesDir(uid), '.secrets');

// ── Global skill roots (machine-global, read-only, outside WS_ROOT) ─────
// Skills the user already keeps for OTHER agent hosts on this machine, read
// purely for interop: `~/.claude/skills` (claude-code) and `~/.codex/skills`
// (codex). Both CLIs use the same `<id>/SKILL.md` layout, and each ships its
// system skills under a dot dir (`.system` etc.) which SkillLoader skips.
// There is intentionally NO CogSeed-native `~/.cogseed/skills` root: it was unused
// (no installer ever populated it) and only widened the untrusted-content
// attack surface, so it was dropped — CogSeed skills live under the data root
// (custom / marketplace) or in tracked external packages instead. All roots
// here are READ-ONLY to CogSeed: never write, normalize, or reconcile them.
// Gated by the `global_skill_roots_enabled` preference and injected only into
// in-app task/authoring sessions — never through the cogseed-bridge, because
// each CLI reads its own global dir natively (see skill-registry.ts::listSkillsForBridge).
export const globalSkillRoots = (): string[] => [
  path.join(os.homedir(), '.claude', 'skills'),
  path.join(os.homedir(), '.codex', 'skills'),
];

// ── Global recycle bin (machine-private, user-managed) ──────────────────
// `<uid>/local/recycle/` stores recoverable snapshots for destructive
// actions. Sync-driven remote tombstones and in-app deletes both archive
// complete cloud-relative file sets here before unlinking from cloud/.
export const userRecycleDir = (uid: string) => path.join(userLocalRoot(uid), 'recycle');

// Per-user local workspace selection (features/user_workspace.ts): the
// absolute path of the folder the user picked + a recents list. Absolute
// paths are machine-specific, so this is never synced.
export const userWorkspaceConfigFile = (uid: string) => path.join(userLocalRoot(uid), 'workspace.json');

// Legacy one-time marker kept only so old installs/tests that reference the
// path do not break. Native pickers now always provide a safe CogSeed-owned
// defaultPath and never intentionally hand off to the OS last-used directory.
export const pickerFirstOpenMarkerFile = (uid: string) => path.join(userLocalRoot(uid), '.picker-first-open-seeded');

// ── Expert signals (machine-private, append-only) ───────────────────────
// Per-day jsonl of T0/T1 user behavior signals emitted by bus.ts turn-end
// hook + IPC handlers (retry/skip/form/silence). Local-only: signals are
// extractor-version dependent and shouldn't cross devices; they're inputs
// to reflection / patch suggester / critic (phase 1+). See plan
// `Common/docs/plans/expert-signals-phase-0.md`. Daily rotation keeps query
// scoped to a date range; no archive sweep yet (50-200 KB/day × 365 ≈
// 18-73 MB/year is acceptable for append-only jsonl).
export const userSignalsDir = (uid: string) => path.join(userLocalRoot(uid), 'signals');
/** Returns `<signalsDir>/<yyyy-mm-dd>.jsonl`. `date` defaults to today (local). */
export const signalsDailyFile = (uid: string, date?: Date) => {
  const d = date || new Date();
  const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  return path.join(userSignalsDir(uid), `${ymd}.jsonl`);
};

// ── Quality validator reports (machine-private) ──────────────────────────
// Per-spec ValidationReport produced by `src/main/quality/`. Local-only:
// validator version + ruleset are tied to the installed build, so a report
// from one machine isn't authoritative on another; the validator re-runs at
// every write anyway, so persistence is informational (UI rail / evolution
// signal source), not load-bearing. Only the latest report per spec is kept.
export const userQualityReportsDir = (uid: string) => path.join(userLocalRoot(uid), 'quality_reports');
export const userQualitySkillsDir  = (uid: string) => path.join(userQualityReportsDir(uid), 'skills');
export const userQualityAgentsDir  = (uid: string) => path.join(userQualityReportsDir(uid), 'agents');
export const qualitySkillReportFile = (uid: string, sid: string) =>
  path.join(userQualitySkillsDir(uid), `${sid}.json`);
export const qualityAgentReportFile = (uid: string, aid: string) =>
  path.join(userQualityAgentsDir(uid), `${aid}.json`);

// Composer-only attachment drafts. These bytes are not message content yet, so
// they stay local until a send flow adopts them into cloud/chat_attachments/<cid>/.
export const userChatAttachmentDraftsDir = (uid: string) => path.join(userLocalRoot(uid), 'chat_attachment_drafts');
export const chatAttachmentDraftDir      = (uid: string, cid: string) => path.join(userChatAttachmentDraftsDir(uid), cid);

// ── Multi-device sync (machine-private state) ────────────────────────────
// `<uid>/local/sync/` is the engine's per-machine bookkeeping; nothing here
// crosses devices (per plan §3.2). `index.json` is the last-synced snapshot
// (path → {sha256, size, mtime_ms, _v, compressed}), `state.json` carries
// generation / pending_uploads / device_id, and `conflicts/` retains
// overwritten versions. Recoverable deletes live in `local/recycle/`, shared
// with in-app deletes.
export const userSyncDir          = (uid: string) => path.join(userLocalRoot(uid), 'sync');
export const userSyncIndexFile    = (uid: string) => path.join(userSyncDir(uid), 'index.json');
export const userSyncStateFile    = (uid: string) => path.join(userSyncDir(uid), 'state.json');
export const userSyncConflictsDir = (uid: string) => path.join(userSyncDir(uid), 'conflicts');
// Legacy location; new batches are written to userRecycleDir().
export const userSyncRecycleDir   = (uid: string) => path.join(userSyncDir(uid), 'recycle');
// Cached copy of the last-fetched cloud manifest. Read on engine startup so
// the settings card's storage breakdown can render instantly without
// waiting for a network round-trip. Refreshed at the end of every
// successful sync pass.
export const userSyncManifestCacheFile = (uid: string) =>
  path.join(userSyncDir(uid), 'manifest_cached.json');
// One-shot structural move map written by v4 project-layout migration. The
// sync engine uses it to force-push new project-contained paths and tombstone
// old top-level paths without treating the migration as an accidental mass
// delete.
export const userSyncProjectLayoutMovesFile = (uid: string) =>
  path.join(userSyncDir(uid), 'project-layout-v4-moves.json');

// ── Build-time resources (shipped with installer, read-only) ────────────
// The 95MB ONNX embedding model ships via electron-builder's `extraResources`
// (it does not go through asar); dev and packaged builds have different paths:
//   dev:    PC/resources/embedding-model/
//   packed: <app>/Contents/Resources/embedding-model/      (darwin)
//           <app>/resources/embedding-model/               (win/linux)
// We deliberately don't depend on electron.app here — keeps the function
// usable from unit tests / scripts. `process.resourcesPath` only exists in
// the Electron runtime; in dev we fall back to the repo layout.
export function embeddingModelDir(): string {
  const rp = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (rp && !rp.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`)) {
    // Packaged: process.resourcesPath points to app.Resources.
    return path.join(rp, 'embedding-model');
  }
  // Dev (when Electron runs electron-stub, resourcesPath points to electron
  // itself — filtered out by the line above; in other tsx / node scripts
  // resourcesPath simply does not exist).
  return path.join(PC_ROOT, 'resources', 'embedding-model');
}

/** Speech-to-text (sherpa-onnx) model directory, shipped via `extraResources`.
 *
 *   dev:    PC/resources/sherpa-onnx/
 *   packed: <app>/Contents/Resources/sherpa-onnx/   (darwin)
 *           <app>/resources/sherpa-onnx/            (win/linux)
 */
export function sttModelDir(): string {
  const rp = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (rp && !rp.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`)) {
    return path.join(rp, 'sherpa-onnx');
  }
  return path.join(PC_ROOT, 'resources', 'sherpa-onnx');
}

/** Runtime binaries shipped via electron-builder `extraResources`.
 *
 *   dev:    PC/resources/runtime/
 *   packed: <app>/Contents/Resources/runtime/      (darwin)
 *           <app>/resources/runtime/               (win/linux)
 */
export function runtimeResourcesDir(): string {
  const rp = (process as unknown as { resourcesPath?: string }).resourcesPath;
  if (rp && !rp.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`)) {
    return path.join(rp, 'runtime');
  }
  return path.join(PC_ROOT, 'resources', 'runtime');
}

/** Official Tencent Meeting runtime; sibling of the other packaged native resources. */
export const userTencentMeetingConfigDir = (uid: string) => path.join(userLocalConfigDir(uid), 'tencent-meeting');
export const userTencentMeetingDataDir = (uid: string) => path.join(userLocalRoot(uid), 'connectors', 'tencent-meeting');

/** Managed connector executables and vendor-owned credentials never cross account roots. */
export const userConnectorRuntimeDir = (uid: string) => path.join(userLocalRoot(uid), 'connectors', 'runtimes');
export const userConnectorCliStateDir = (uid: string, id: string) => path.join(userLocalRoot(uid), 'connectors', id, 'cli-state');

export function tencentMeetingBinaryPath(): string | null {
  const manifest = require('../../bin/tencent-meeting-runtime.cjs');
  const asset = manifest.assets[`${process.platform}-${process.arch}`];
  return asset ? path.join(path.dirname(runtimeResourcesDir()), 'tencent-meeting', asset.name) : null;
}

/** `${process.platform}-${process.arch}` → vendored OfficeCLI asset name.
 *  Mirrors `scripts/fetch-officecli.cjs`. Desktop targets only (mac + win). */
const OFFICECLI_ASSETS: Readonly<Record<string, string>> = {
  'darwin-arm64': 'officecli-mac-arm64',
  'darwin-x64': 'officecli-mac-x64',
  'win32-x64': 'officecli-win-x64.exe',
  'win32-arm64': 'officecli-win-arm64.exe',
};

/** Absolute path to the OfficeCLI binary for the current platform/arch, or
 *  null when no asset ships for it. Shipped via electron-builder
 *  `extraResources`:
 *    dev:    PC/resources/officecli/
 *    packed: <app>/Contents/Resources/officecli/   (darwin)
 *            <app>/resources/officecli/             (win)
 */
export function officeCliBinaryPath(): string | null {
  const asset = OFFICECLI_ASSETS[`${process.platform}-${process.arch}`];
  if (!asset) return null;
  const rp = (process as unknown as { resourcesPath?: string }).resourcesPath;
  const dir = (rp && !rp.includes(`${path.sep}node_modules${path.sep}electron${path.sep}`))
    ? path.join(rp, 'officecli')
    : path.join(PC_ROOT, 'resources', 'officecli');
  return path.join(dir, asset);
}

// Builtin marketplace resources under `resources/builtin/marketplace/` are only
// a first-run/offline seed. Installed runtime content still lands in
// `<uid>/local/marketplace/` and is reconciled from the cloud manifest.

// ── User workspace (user-facing working directory for agent output) ──────
// Default: `userWorkSpace/` next to the workspace root (i.e. inside the
// install container, sibling of `data/`). The actual per-user selection is
// stored in a JSON config managed by features/user_workspace.ts; this
// constant is only the fallback default.
export const DEFAULT_USER_WORKSPACE = path.join(WS_ROOT, '..', 'userWorkSpace');

// ── Init: mkdir the top-level skeleton ───────────────────────────────────
// Only the top-level shared directories are created here; per-uid sub-trees
// are mkdir'd on demand by `features/users.activateUser(uid)`.
export function ensureTopLevelLayout(): void {
  for (const d of [LOGS_DIR, VENV_ROOT, DEFAULT_USER_WORKSPACE]) {
    fs.mkdirSync(d, { recursive: true });
  }
}

// Mkdir on module load — keeps legacy behavior of "paths.ts import = dir ready".
ensureTopLevelLayout();

// ── Per-user layout (called by activateUser) ─────────────────────────────
// Single-uid directory skeleton: every `<uid>/cloud/*` + `<uid>/local/*`
// sub-directory.
export function ensureUserLayout(uid: string): void {
  const dirs = [
    userChatsDir(uid),
    userChatAttachmentsDir(uid),
    userChatArtifactsDir(uid),
    userSessionsDir(uid),
    userContextsDir(uid),
    userKbDir(uid),
    userMemoryDir(uid),
    userCognitionDir(uid),
    userCreatorCloudDir(uid),
    userCreatorLocalDir(uid),
    userAgentsDir(uid),
    userSkillsDir(uid),
    userOntologyDir(uid),
    userProjectsDir(uid),
    userMarketplaceAgentsDir(uid),
    userMarketplaceSkillsDir(uid),
    userSystemSkillsDir(uid),
    userMarketplaceDirCloud(uid),
    // userMetaDir is deprecated — per-agent meta now lands in the
    // `agents/<aid>/meta/` sub-directory, mkdir'd on demand at agent
    // creation time, so no top-level placeholder is required.
    userCloudConfigDir(uid),
    userLocalConfigDir(uid),
    userSearchDir(uid),
    userTestDir(uid),
    userFileCacheDir(uid),
    userChatAttachmentDraftsDir(uid),
    userToolResultsDir(uid),
    userSyncDir(uid),
    userSyncConflictsDir(uid),
    userLocalContextsDir(uid),
    userKbDir(uid),
    userQualitySkillsDir(uid),
    userQualityAgentsDir(uid),
    userSignalsDir(uid),
    userPackagesDir(uid),
  ];
  for (const d of dirs) fs.mkdirSync(d, { recursive: true });

  // Legacy sweep: `contexts_tmp/` was the staging area for the retired
  // two-region KB design (see features/contexts.ts header). Older builds
  // created the empty dir on every activate; remove it once if still
  // present + empty, leave it alone if a user somehow stuffed files there.
  const legacyContextsTmp = path.join(userLocalRoot(uid), 'contexts_tmp');
  try { fs.rmdirSync(legacyContextsTmp); } catch { /* ENOENT or ENOTEMPTY — both fine */ }
}

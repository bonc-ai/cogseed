/**
 * Agents — listing, custom CRUD, marketplace installs, inline edit chat.
 *
 * Mirrors the skills module shape. Two sources:
 *   marketplace — <uid>/local/marketplace/agents/<id>/agent.json
 *   custom      — <uid>/cloud/agents/<id>/agent.json
 *
 * Schema (one JSON per agent):
 *   { agent_id, name, description, workflow, created_at, updated_at }
 *
 * The inline "edit" chat lets the LLM refine an agent by emitting one
 * `<agent>...</agent>` container per turn, whose children are the fields
 * to update: `<name>` / `<description>` / `<icon>` / `<workflow>` /
 * `<skills>` / `<inputs>`. Each child is a full-replacement update for that
 * field.
 */

import * as crypto from 'node:crypto';
import type { ReadInputProof } from '../util/read-input-proof';
import * as fs from 'node:fs';
import * as fsp from 'node:fs/promises';
import * as path from 'node:path';

import type { AgentTool } from '#core-agent';

import {
  userAgentsDir, userSkillsDir, userAgentChatDir, userSessionFile, WS_ROOT,
  agentDir, agentDefinitionFile, agentRuntimeStatsFile,
  userMarketplaceAgentsDir, userMarketplaceAgentDir, userMarketplaceSkillsDir,
  userAgentRuntimeConfigFile, userMemoryDir, userAgentCatalogCacheFile, userComponentEnabledFile,
} from '../paths';
import { currentAppVersion } from './marketplace';
import { isBundledAgentId } from './builtin_bundled';
import { chatAttachmentDirForConversation } from '../util/project-layout';
import { evictSession } from '../model/core-agent/session-store';
import { getActiveUserId } from './users';
import { fileEditLock } from '../util/locks';
import { withAssistantLifecycleAdmission, assertAssistantLifecycleAvailable } from './assistant_lifecycle/admission';
import { createLogger } from '../logger';
import { t, buildLanguageDirective, descriptionLang } from '../i18n';
import { getLanguage, getUiLanguage } from './config';
import { getWorkspacePath } from './user_workspace';
import { buildAttachmentManifest } from './chat_attachments';
import { addAgentEntry, listAgentEntries, removeAgentEntry, replaceAgentEntry } from './memory';
import type { AgentGlossaryEntry } from './agent_inheritance';
import {
  normalizeAgentRuntimeStatsFile,
  recordAgentRuntimeStatsForDevice,
  type AgentRuntimeStatsBucket,
} from './agent_runtime_stats';
import { getCurrentDevice } from '../util/device';
import {
  creatorBindingPolicyMatchesManifest,
  readCreatorAgentBinding,
  type CreatorAgentBinding as StoredCreatorAgentBinding,
  type CreatorAgentBindingPolicy,
} from './creator/agent-binding-store';
import { readCreatorPresetVersion } from './creator/store';
import { creatorManifestDigest } from './creator/verification-service';

const log = createLogger('agents');

// Custom agents / skills roots — resolved from the active uid every call.
function CUSTOM_AGENTS_DIR(): string { return userAgentsDir(getActiveUserId()); }
function CUSTOM_SKILLS_DIR(): string { return userSkillsDir(getActiveUserId()); }
import { prompts } from '../prompts/loader';
import { buildRuntimeDatetimeBlock } from '../prompts/runtime_context';
import { findOuterTagRanges } from '../util/markdown-prose-code';
import {
  nowIso, genAgentId, safeId,
  readJson, writeJson, writeJsonSync,
  appendJsonlAtomic, invalidateLineCount, readJsonl,
} from '../storage';
import {
  listSkillSpecsForAgentMetadata,
  normalizeKnownSkillRefsForDisplay,
  openSkillReadRoots,
  resolveSkillAllowlistRefs,
  searchOpenTierSkills,
  type SkillAllowlistRef,
} from '../model/core-agent/skill-registry';
import { readDisabledSets, setAgentEnabled } from './component_enabled';
import { effectiveAgentEnabled as _effectiveEnabled, isHubDisabledMarketplaceAgent as _hubDisabled } from './agent_hub_status';
import { renameAgentInMembers } from './group_chat/state';
import { validateAgentSpec, ValidationReport as QualityReport } from '../quality';
import { persistReport as persistQualityReport } from '../quality/report';
import {
  DEFAULT_MARKETPLACE_CATEGORY_CODE,
  normalizeMarketplaceCategoryCode,
} from './marketplace_biz';
import { normalizeInstallVersion } from './marketplace_installs';
import { app as electronApp } from 'electron';
import { readAgentDependencyState, withUserDisabledDependencies, type AgentDependencyState } from './agent_dependency_state';
import { isKnownBuiltinRef, parseBuiltinRef } from './agent_builtin_capabilities';
import { activeUpdateFailure, readAgentUpdateFailures, type AgentUpdateFailure } from './agent_update_failures';
import { refreshMarketplaceContentStatus } from './marketplace/content-status-refresh';
import { NAME_DISPLAY_MAX_UNITS, nameDisplayWidth } from '../util/name-limit';
import {
  getAgentDispatchPolicy,
  inspectAgentEnabledOverrides,
  isAgentChatDispatchable,
  normalizeAgentInteractionMode,
  RETIRED_BUILTIN_AGENT_ID,
  type AgentInteractionMode,
} from './agent-dispatch-policy';
export {
  AGENT_CHAT_UNAVAILABLE_ERROR_CODE,
  MANAGEMENT_ONLY_AGENT_ERROR_CODE,
  assertAgentChatDispatchable,
  normalizeAgentInteractionMode,
  type AgentDispatchPolicy,
} from './agent-dispatch-policy';
export { getAgentDispatchPolicy, isAgentChatDispatchable };

export type AgentSource = 'marketplace' | 'custom';
type AgentSourceInput = AgentSource | 'builtin';
export type AgentPrioritySource = 'builtin' | 'platform' | 'custom';

export type AgentInputType = 'text' | 'textarea' | 'select' | 'multiselect' | 'number' | 'boolean' | 'file' | 'directory';

export interface AgentInputOption {
  value: string;
  label: string;
}

export type AgentInputUiLanguage = 'zh' | 'en' | 'ja' | 'pt';

/** Declarative schema for an agent's user-facing input parameters.
 * Populated by the agent-edit LLM (or commander quick-create) via the
 * `<inputs>` child of the `<agent>` update container; consumed at run
 * time by the agent itself per `chat_agent_in_group.md` § inputs_schema
 * mandatory-confirmation trigger (it emits a fenced `agent-input-form` block when fields
 * are missing or low-confidence) and by the chat-bubble form widget
 * (renderer renders it). */
export interface AgentInput {
  /** snake_case key, unique within an agent. */
  id: string;
  label: string;
  description?: string;
  type: AgentInputType;
  required?: boolean;
  /** Always defined. text/textarea → string; number → number;
   * boolean → boolean; select → option value (string); multiselect → string[];
   * file → string (single) or string[] (when `multiple`). For `file` the
   * default is always `""` / `[]` — model authors can't pre-pick a file. */
  default: string | number | boolean | string[];
  /** Optional select defaults resolved from the current User UI language.
   * Values must reference declared option values; `default` remains the
   * unavailable/unsupported-language fallback. */
  default_by_ui_language?: Partial<Record<AgentInputUiLanguage, string>>;
  /** Required for select/multiselect; ignored otherwise. */
  options?: AgentInputOption[];
  placeholder?: string;
  min?: number;
  max?: number;
  /** `file` only — allow picking more than one file. Default false. */
  multiple?: boolean;
  /** `file` only — `accept` attribute hint passed to `<input type=file>`,
   * e.g. `".pdf,.docx"` or `"image/*"`. Optional. */
  accept?: string;
}

export interface AgentProfileEntry {
  title: string;
  description?: string;
  tool?: string;
  source?: string;
  scope?: string;
  updated_at?: string;
  kept?: boolean;
}

export interface AgentProfileStat {
  key: string;
  value: string | number;
  unit?: string;
  label?: string;
}

export interface AgentProfileRecent {
  title: string;
  when?: string;
  project?: string;
}

export interface AgentProfileScope {
  accepts?: string[];
  rejects?: string[];
}

/** Structured, display-facing profile for richer agents. Old agents can omit
 *  it entirely and still render from description/workflow/skills. New specs
 *  persist knowhow / standards as top-level fields; `profile` is the
 *  normalized read shape consumed by UI/runtime. */
export interface AgentProfile {
  role?: string;
  dispatch?: string;
  knowhow?: string[];
  standards?: string[];
  /** Parsed from `<tools>` inside `<agent>`. Empty tag body -> explicit zero. */
  tools?: string[];
  /** Legacy/read-only compatibility. New authoring must use top-level
   *  `workflow` markdown instead of profile.workflow. */
  workflow?: AgentProfileEntry[];
  scope?: AgentProfileScope;
  stats?: AgentProfileStat[];
  recent?: AgentProfileRecent[];
  /** Display-only memory assembled from the per-agent memory store on read.
   *  New authoring must not generate agent.json profile.memory. */
  memory?: AgentProfileEntry[];
  assets?: string[];
  serving?: string[];
}

export type AgentRuntimeStats = AgentRuntimeStatsBucket;

export interface AgentCreatorBinding {
  schemaVersion: 1;
  presetId: string;
  version: string;
  manifestDigest: string;
  materializationRevision: string;
}

export interface Agent {
  agent_id: string;
  name: string;
  /** Chinese description (zh locale). May be empty. */
  description_zh: string;
  /** English description (en locale). May be empty. */
  description_en: string;
  workflow: string;
  /** Display avatar — paired (icon id, color id). Both come from
   * `renderer/modules/avatar.js` constants. Optional: missing fields fall
   * back to a deterministic hash of `agent_id` at render time so old
   * agents stay stable without a migration pass. */
  icon?: string;
  color?: string;
  /** Skill ids/names this agent declares as workflow dependencies.
   * Runtime group-chat agents use this as an upper bound, then inject only
   * dependencies also named in `workflow`. Undefined means no upper bound;
   * [] means explicit zero skills.
   * Maintained exclusively by the agent-edit LLM via the `<skills>` child of
   * the `<agent>` container. Not exposed in the UI. */
  skill_list?: string[];
  /** User-facing input schema. Three-state:
   *   - undefined / field missing → agent needs no up-front confirmation
   *   - []                        → explicit zero inputs
   *   - AgentInput[] non-empty    → commander must first emit an
   *     `agent-input-form` block before @-mentioning the agent
   * Maintained exclusively by the agent-edit LLM via the `<inputs>` child
   * of the `<agent>` container. */
  inputs?: AgentInput[];
  /** Interactive agents need ongoing user back-and-forth (tutoring,
   * Q&A, role-play). When the agent's plan step is `in_progress`, the
   * group-chat input box auto-targets the agent so the user doesn't have
   * to manually @-mention every reply. Maintained by the agent-edit LLM
   * via the `<interactive>` child of `<agent>`; missing = false. */
  interactive?: boolean;
  /** Rich display profile for "AI employee" style agents. This is optional
   *  compatibility data: marketplace/new agents can provide it explicitly,
   *  while legacy agents keep using description/workflow. */
  profile?: AgentProfile;
  /** Immutable Creator provenance validated again by dispatch policy. */
  creator_binding?: AgentCreatorBinding;
  /** Runtime-derived counters. Stored outside agent.json so the definition is
   *  not rewritten on every dispatch; merged into list/detail reads. */
  runtime_stats?: AgentRuntimeStats;
  /** Execution backend. Missing / `kind === 'in_process'` (the default)
   *  means the agent runs through `core-agent` like every existing
   *  agent. `kind === 'cli'` routes the worker turn through
   *  `features/local_agents/runner.ts` to spawn a local coding CLI
   *  (claude code / codex / openclaw / opencode / hermes). The field is
   *  set at create time from the modal's runtime selector and edited
   *  via the dedicated `chat_agent_setup_cli.md` prompt; the LLM
   *  doesn't author it directly. */
  runtime?: AgentRuntime;
  /** Normalized CogSeed agent protocol contract. Derived at load time and
   *  optionally persisted so runtime callers have one stable governance shape
   *  for in-process agents and external CLI expert agents. */
  interface_contract?: AgentInterfaceContract;
  /** Management-only Agents cannot be launched as ordinary chat workers. */
  interaction_mode?: AgentInteractionMode;
  /** Marketplace category code. Empty string only for legacy/manual specs.
   *  Maintained by hidden create defaults and by the agent-edit LLM's `<category>` sub-tag. */
  category: string;
  /** Connector instance ids previously selected for this agent. Runtime
   *  group-chat agents now share the commander's connector visibility; this is
   *  retained as UI/compatibility metadata. Maintained by the agent edit UI,
   *  NOT by the agent-edit LLM. */
  enabled_connectors?: string[];
  /** Output rendering preference — agent-level hint injected into the worker
   *  system prompt at dispatch time. Four user-facing values, progressive
   *  capability disclosure:
   *    - `'auto'`: default. The model chooses the lightest useful
   *      presentation: plain text/Markdown, inline dashboard, or interactive app.
   *    - `'text'`: blocks `:::dashboard` + `create_artifact`. The plain-reply
   *      hard constraint.
   *    - `'dashboard'`: allows `:::dashboard` blocks; still blocks `create_artifact`.
   *    - `'artifact'`: allows both `:::dashboard` and `create_artifact`.
   *  Legacy aliases kept for back-compat: `'markdown_only'` (old name for
   *  `'text'`) and `'allow_artifacts'` (old name for `'artifact'`).
   *  Missing field = auto. Authored by the agent edit UI dropdown, NOT the
   *  agent-edit LLM. See `bus.ts::buildOutputFormatHint`. */
  output_format?: OutputFormat;
  /** Per-agent default model for in-process turns. Absent = follow the
   *  global default entry (auth priority rank 1). CLI / p3394-gateway
   *  agents ignore this — their model binding lives on `runtime.model`.
   *  Authored by the agent edit UI, NOT the agent-edit LLM. */
  default_model?: { provider: string; model: string };
  /** Per-agent default thinking strength for in-process turns. Absent =
   *  follow the global `thinking_level` preference. Only meaningful for
   *  in-process agents. Authored by the agent edit UI. */
  default_thinking?: 'off' | 'low' | 'high';
  source: AgentSource;
  created_at: string;
  updated_at: string;
  /** **Computed at load time, not persisted.** Filled by `listAgents` /
   *  `getAgent` from `features/component_enabled.ts`. Defaults to true
   *  unless the user has explicitly disabled the agent. Don't write this
   *  field back to disk. */
  enabled: boolean;
  /** Marketplace author uid. Kept optional for install/reconcile compatibility; global UI
   *  surfaces must not render it. */
  create_uid?: string;
  /** Marketplace install version for `source==='marketplace'`. Read from `_install.json` so the
   *  agents-tab card can render a `v1.0.0` chip alongside the category. Custom agents leave
   *  this undefined (version is a publish concept, not authored locally). */
  version?: string;
  /** Marketplace install freshness read from `_install.json`. Renderer marketplace uses this
   *  to decide whether the server listing is newer than the local install. */
  marketplace_published_at?: number;
  marketplace_updated_at?: number;
  /** Server-side fresh-install seed flag mirrored from marketplace metadata. */
  default_install?: boolean;
  /** Dev-only publishing metadata mirrored from marketplace metadata. */
  is_open_source?: boolean;
  /** Marketplace review lifecycle status mirrored from marketplace metadata. */
  status?: string;
  /** Install provenance for marketplace-root agents. `builtin` means the
   *  packaged fallback copy, which wins conflict arbitration over platform
   *  marketplace installs and custom agents. */
  seed_source?: string;
  /** Derived on listing (not persisted): the packaged app ships this agent. Bundled agents are
   *  not managed from the installed page (no disable / uninstall); see `builtin_bundled.ts`. */
  bundled?: boolean;
  /** Derived on listing (not persisted): dependency state of an installed marketplace agent. */
  dependency_state?: AgentDependencyState;
  /** Derived from the install record's author uid: `"0"` is official, any other author is a community contribution. */
  author_tier?: 'official' | 'community';
  /** Derived on listing: set when an update of this installed marketplace agent failed; the installed version still works. */
  update_failure?: AgentUpdateFailure;
  /** 市场 Agent 被 Hub 停用：本机不可用（`enabled` 已含此因素），界面据此提示原因。 */
  hub_disabled?: boolean;
}

export interface AgentRaw {
  agent_id?: string;
  _v?: unknown;
  name?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  workflow?: string;
  created_at?: string;
  updated_at?: string;
  skill_list?: unknown;
  inputs?: unknown;
  icon?: unknown;
  color?: unknown;
  interactive?: unknown;
  runtime?: unknown;
  interface_contract?: unknown;
  interaction_mode?: unknown;
  category?: unknown;
  status?: unknown;
  state?: unknown;
  disabled_reason?: unknown;
  enabled_connectors?: unknown;
  output_format?: unknown;
  default_model?: unknown;
  default_thinking?: unknown;
  profile?: unknown;
  role?: unknown;
  dispatch?: unknown;
  knowhow?: unknown;
  standards?: unknown;
  flow?: unknown;
  workflow_steps?: unknown;
  doYes?: unknown;
  doNo?: unknown;
  stats?: unknown;
  runtime_stats?: unknown;
  creator_binding?: unknown;
  recent?: unknown;
  memory?: unknown;
  assets?: unknown;
  serving?: unknown;
}

/** Agent output rendering preference. Four user-facing values
 *  (`'auto' | 'text' | 'dashboard' | 'artifact'`); the create modal defaults
 *  to `'auto'`. Legacy values are accepted and canonicalized on read/write:
 *  `'markdown_only'` → `'text'`, `'allow_artifacts'` → `'artifact'`.
 *  Missing field on disk = auto. */
export type OutputFormat = 'auto' | 'text' | 'dashboard' | 'artifact' | 'markdown_only' | 'allow_artifacts';
const _OUTPUT_FORMAT_VALUES = new Set<OutputFormat>(['auto', 'text', 'dashboard', 'artifact', 'markdown_only', 'allow_artifacts']);

function _canonicalOutputFormat(v: unknown): Exclude<OutputFormat, 'markdown_only' | 'allow_artifacts'> | null {
  if (v === 'markdown_only') return 'text';
  if (v === 'allow_artifacts') return 'artifact';
  if (v === 'auto' || v === 'text' || v === 'dashboard' || v === 'artifact') return v;
  return null;
}

/** Per-agent execution backend. See `Agent.runtime`. */
export type AgentRuntime =
  | { kind: 'in_process' }
  | {
      kind: 'cli';
      /** Canonical CLI type — must match `LOCAL_CLI_TYPES` in
       *  `features/local_agents/registry.ts`. Validated on read; an
       *  unknown value drops the runtime field entirely. */
      cli: string;
      /** Optional model id; empty means "let the CLI pick its default". */
      model?: string;
      /** Extra CLI flags appended after our own args. Strings only;
       *  not shell-parsed by us. */
      custom_args?: string[];
      /** Optional synthetic custom-provider id (`cp:<id>`). */
      cli_provider_id?: string;
    }
  | {
      /** P3394-managed external agent: every turn goes through the bridge's
       *  outbound hub to the agent's p3394-gateway node — one protocol for
       *  any external agent (agent-modal 「外接」tab, P3394 way). */
      kind: 'p3394-gateway';
      /** Canonical CLI type the gateway wraps (matches LOCAL_CLI_TYPES). */
      cli: string;
      /** Optional model id forwarded to the wrapped CLI runtime. */
      model?: string;
      /** Extra CLI flags forwarded without shell parsing. */
      custom_args?: string[];
      /** Optional synthetic custom-provider id (`cp:<id>`). */
      cli_provider_id?: string;
      /** 自定义模型参数模板（含 {model} 占位，如 '--model {model}'）——
       *  spawn 网关时注入 P3394_AGENT_MODEL_ARGS。预设之外的智能体声明
       *  即获得模型控制（「任意外接智能体可直接接进来」的声明通道）。 */
      model_args?: string;
      /** 同上，强度参数模板（含 {effort} 占位）→ P3394_AGENT_EFFORT_ARGS。 */
      effort_args?: string;
    };

export interface AgentInterfaceContract {
  version: 1;
  role: 'cogseed_core' | 'external_expert';
  runtime: { kind: 'in_process' } | { kind: 'cli'; cli: string } | { kind: 'p3394-gateway'; cli: string };
  io: {
    input: 'task_message';
    output: 'final_message' | 'final_message_with_artifacts';
  };
  governance: {
    session_role: 'owner_capable' | 'participant_only';
    data_scope: 'visibility_slice' | 'visibility_slice_with_workspace';
    uses_mate_skills: boolean;
    records_process: boolean;
    records_tool_evidence: boolean;
  };
}

// Avatar tokens are validated against the catalog allow-list
// (src/main/data/avatars.json is the single source of truth).
// renderer/modules/avatar.js pulls from the same file, so frontend and
// backend never duplicate it.
import * as avatars from './avatars';
import { createProcessCollector } from './chat_events/process-persist';

function _applyMarketplaceInstallMeta(agent: Agent, dir: string, strict = false): void {
  if (isBundledAgentId(agent.agent_id)) agent.bundled = true;
  try {
    const metaFile = path.join(dir, '_install.json');
    if (!fs.existsSync(metaFile)) return;
    const meta = JSON.parse(fs.readFileSync(metaFile, 'utf8'));
    if (!meta || typeof meta !== 'object') {
      if (strict) throw new Error('invalid marketplace agent install metadata');
      return;
    }
    if (strict && (Array.isArray(meta)
      || ['status', 'state'].some(key => meta[key] !== undefined && typeof meta[key] !== 'string'))) {
      throw new Error('invalid marketplace agent install state');
    }
    agent.version = normalizeInstallVersion(meta.version);
    if (typeof meta.published_at === 'number') agent.marketplace_published_at = meta.published_at;
    if (typeof meta.updated_at === 'number') agent.marketplace_updated_at = meta.updated_at;
    if (typeof meta.default_install === 'boolean') agent.default_install = meta.default_install;
    if (typeof meta.is_open_source === 'boolean') agent.is_open_source = meta.is_open_source;
    if (typeof meta.status === 'string') agent.status = meta.status;
    else if (typeof meta.state === 'string') agent.status = meta.state;
    if (typeof meta.seed_source === 'string') agent.seed_source = meta.seed_source;
    // Official content is published with author uid "0"; anything else came from a contributor.
    if (typeof meta.create_uid === 'string' && meta.create_uid.trim()) {
      agent.author_tier = meta.create_uid.trim() === '0' ? 'official' : 'community';
    }
  } catch (err) {
    if (strict) throw err;
    log.warn(`marketplace agent install metadata unreadable dir=${dir}: ${(err as Error).message}`);
  }
}

export function agentPrioritySource(agent: Pick<Agent, 'source' | 'seed_source'>): AgentPrioritySource {
  if (agent.source === 'custom') return 'custom';
  return agent.seed_source === 'builtin' ? 'builtin' : 'platform';
}

export function agentPriorityRank(agent: Pick<Agent, 'source' | 'seed_source'>): number {
  switch (agentPrioritySource(agent)) {
    case 'builtin': return 0;
    case 'platform': return 1;
    case 'custom': return 2;
    default: return 99;
  }
}

export interface AgentChatMeta { session_id?: string; [k: string]: unknown }

// ─────────────────────────────────────────────────────────────────────────
// 1. Builtin agent sync (startup)
// ─────────────────────────────────────────────────────────────────────────

// `syncBuiltinAgents` / `hashTree` / `_isMarketplaceInstalled` removed — marketplace installs
// now write to `<uid>/local/marketplace/agents/` directly.

// ─────────────────────────────────────────────────────────────────────────
// 2. Read / list
// ─────────────────────────────────────────────────────────────────────────

function normalizeAgentSource(source: AgentSourceInput): AgentSource {
  return source === 'builtin' ? 'marketplace' : source;
}

function isMarketplaceSource(source: AgentSourceInput): boolean {
  return normalizeAgentSource(source) === 'marketplace';
}

/** Resolve where a given source's agents live on disk. */
function agentBaseDir(source: AgentSourceInput): string {
  const uid = getActiveUserId();
  return isMarketplaceSource(source) ? userMarketplaceAgentsDir(uid) : userAgentsDir(uid);
}

/** Helpers replacing the removed `builtinAgentDir` / `builtinAgentDefinitionFile`.
 *  Same shape but per-user (marketplace installs are per-user, not per-machine). */
function _platformAgentDir(agentId: string): string {
  return userMarketplaceAgentDir(getActiveUserId(), agentId);
}
function _platformAgentSpecFile(agentId: string): string {
  return path.join(_platformAgentDir(agentId), 'agent.json');
}

const INPUT_ID_RE = /^[a-z_][a-z0-9_]{0,31}$/;
const ALLOWED_INPUT_TYPES: readonly AgentInputType[] = ['text', 'textarea', 'select', 'multiselect', 'number', 'boolean', 'file', 'directory'];

// Reserved agent display names — collide with the commander role surfaced in
// the chat-recipient chip and the sidebar tab. The bus router also keys
// "commander" as a member id, so we guard localized display names and the
// English form. Comparison is case-insensitive after stripping all whitespace;
// whitespace itself is rejected by the charset guard below.
const RESERVED_AGENT_NAMES = new Set(['指挥官', '总指挥', 'コマンダー', '司令官', 'commander', 'cogseed']);
function _agentNameKey(name: string): string {
  return String(name || '').replace(/\s+/g, '').toLowerCase();
}
function assertAgentNameAllowed(name: string): void {
  const key = _agentNameKey(name);
  if (!key) return; // empty handled elsewhere (defaults to t('agent.default_name'))
  if (/\s/.test(String(name))) assertAgentNameCharsetValid(name);
  assertAgentNameNotReserved(name, key);
  assertAgentNameCharsetValid(name);
}

function assertAgentNameNotReserved(name: string, key = _agentNameKey(name)): void {
  if (RESERVED_AGENT_NAMES.has(key)) {
    const err: any = new Error(`agent name "${name}" is reserved`);
    err.code = 'E_AGENT_NAME_RESERVED';
    throw err;
  }
}

function throwAgentNameTooLong(): never {
  throw Object.assign(new Error(`agent name longer than ${NAME_DISPLAY_MAX_UNITS} display units`), {
    code: 'E_AGENT_NAME_TOO_LONG',
  });
}

function assertAgentNameDisplayWidth(name: string): void {
  if (nameDisplayWidth(name) > NAME_DISPLAY_MAX_UNITS) throwAgentNameTooLong();
}

// Bound raw input as well as grapheme width so combining sequences stay small.
const PERSONAL_ASSISTANT_NAME_MAX_LENGTH = NAME_DISPLAY_MAX_UNITS * 4;
const NON_DISPLAY_NAME_CHAR = /[^\p{L}\p{M}\p{N}\p{P}\p{Zs}]|\p{Default_Ignorable_Code_Point}/u;
// Keep path separators, mention markers and HTML/Markdown delimiters out,
// including compatibility forms such as the fullwidth slash.
const DISPLAY_NAME_DELIMITER = /[/\\@&"'*[\]]/u;

function normalizePersonalAssistantName(raw: string): string {
  if (raw.length > PERSONAL_ASSISTANT_NAME_MAX_LENGTH) throwAgentNameTooLong();
  const name = raw.trim();
  if (!/[\p{L}\p{N}]/u.test(name) || NON_DISPLAY_NAME_CHAR.test(raw)
      || DISPLAY_NAME_DELIMITER.test(raw.normalize('NFKC'))) {
    throw Object.assign(new Error('invalid personal assistant display name'), {
      code: 'E_AGENT_NAME_INVALID',
    });
  }
  assertAgentNameNotReserved(name);
  assertAgentNameDisplayWidth(name);
  return name;
}

// Management and authoring retain the historical @-token naming contract.
// Personal assistant display names use the router's known-name matching.
const NAME_TOKEN_RE = /^[A-Za-z0-9_一-鿿-]+$/;
function assertAgentNameCharsetValid(name: string): void {
  if (name == null) return;
  const trimmed = String(name);
  if (!trimmed.trim()) return;
  if (trimmed !== trimmed.trim()) {
    const err: any = new Error(`agent name has leading or trailing whitespace`);
    err.code = 'E_AGENT_NAME_INVALID';
    throw err;
  }
  assertAgentNameDisplayWidth(trimmed);
  if (!NAME_TOKEN_RE.test(trimmed)) {
    // Surface the offending literal + the specific bad chars so a streamed
    // error feeds the LLM enough signal to self-correct on the next turn,
    // instead of repeating the same forbidden character.
    const SINGLE_TOKEN_CHAR_RE = /[A-Za-z0-9_一-鿿-]/;
    const bad: string[] = [];
    const seen = new Set<string>();
    for (const ch of trimmed) {
      if (ch === ' ') continue;
      if (SINGLE_TOKEN_CHAR_RE.test(ch)) continue;
      if (!seen.has(ch)) { seen.add(ch); bad.push(ch); }
    }
    const detail = bad.length
      ? `forbidden character${bad.length > 1 ? 's' : ''}: ${bad.map(c => `\`${c}\``).join(' ')}`
      : 'spaces are not allowed';
    const err: any = new Error(`agent name "${trimmed}" contains unsupported characters — ${detail}. Allowed: ASCII letters / digits / \`_\` / \`-\` / CJK U+4E00–U+9FFF. Forbidden include spaces, \`/\` \`\\\` \`.\` \`,\` \`(\` \`)\` \`:\` \`!\` \`?\`, full-width punctuation, kana, hangul, extended-CJK, emoji.`);
    err.code = 'E_AGENT_NAME_INVALID';
    throw err;
  }
}

/** Reject names already in use by another agent (custom OR marketplace).
 *  Matches `_agentNameKey` (case-insensitive, all whitespace stripped) so
 *  "Code Helper" and "codehelper" collide. `excludeAgentId` lets the
 *  update path keep its own name. Caller owns the check at every write
 *  entry — IPC create / IPC update / LLM-driven create+edit — so neither
 *  the UI form nor the LLM can land a duplicate. */
async function assertAgentNameUnique(
  name: string, excludeAgentId?: string,
): Promise<void> {
  const key = _agentNameKey(name);
  if (!key) return;
  const all = await listAgents();
  for (const a of all) {
    if (excludeAgentId && a.agent_id === excludeAgentId) continue;
    if (_agentNameKey(a.name || '') === key) {
      const err: any = new Error(`agent name "${name}" is already in use`);
      err.code = 'E_AGENT_NAME_TAKEN';
      throw err;
    }
  }
}

async function assertAgentNameUniqueForUser(
  userId: string, name: string, excludeAgentId?: string,
): Promise<void> {
  const key = _agentNameKey(name);
  if (!key) return;
  for (const root of [userMarketplaceAgentsDir(userId), userAgentsDir(userId)]) {
    let entries: fs.Dirent[];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); }
    catch { continue; }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      try {
        const raw = await readJson<AgentRaw>(path.join(root, entry.name, 'agent.json'));
        if (excludeAgentId && raw.agent_id === excludeAgentId) continue;
        if (_agentNameKey(typeof raw.name === 'string' ? raw.name : '') === key) {
          const err: any = new Error(`agent name "${name}" is already in use`);
          err.code = 'E_AGENT_NAME_TAKEN';
          throw err;
        }
      } catch (error) {
        if ((error as { code?: string }).code === 'E_AGENT_NAME_TAKEN') throw error;
      }
    }
  }
}

/** One selectable external identity per CLI, regardless of name/model. Read raw
 * sources (not display caches); caller holds the per-user catalog write lock. */
async function assertExternalCliUniqueForUser(
  userId: string, runtime: unknown, excludeAgentId?: string,
): Promise<void> {
  const rt = _normalizeRuntime(runtime);
  if (!rt || rt.kind !== 'p3394-gateway') return;
  for (const root of [userMarketplaceAgentsDir(userId), userAgentsDir(userId)]) {
    let entries: fs.Dirent[];
    try { entries = await fsp.readdir(root, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
      const file = path.join(root, entry.name, 'agent.json');
      let raw: AgentRaw;
      try { raw = await readJson<AgentRaw>(file, { strict: true }); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        // An unreadable spec must not silently permit a duplicate binding.
        throw error;
      }
      if (raw.agent_id === excludeAgentId) continue;
      const existing = _normalizeRuntime(raw.runtime);
      if (existing?.kind === 'p3394-gateway' && existing.cli === rt.cli) {
        throw Object.assign(new Error('external CLI is already connected'), {
          code: 'E_AGENT_CLI_TAKEN', cli: rt.cli, agent_id: raw.agent_id,
        });
      }
    }
  }
}

/**
 * Normalize + validate a candidate `AgentInput[]`. Drop malformed entries
 * with a warn log rather than throw — we don't want one bad field to make
 * an entire agent unreadable. Returns a cleaned array (possibly empty).
 */
export function validateAgentInputs(raw: unknown): AgentInput[] {
  return normalizeAgentInputs(raw, false);
}

/** Runtime forms keep safe case-sensitive submission keys and never drop a
 * requested field silently. Permanent Agent definitions retain their schema. */
export function validateRuntimeFormInputs(raw: unknown): AgentInput[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 32) return [];
  const fields = normalizeAgentInputs(raw, true);
  return fields.length === raw.length ? fields : [];
}

function normalizeAgentInputs(raw: unknown, runtimeForm: boolean): AgentInput[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: AgentInput[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const e = entry as Record<string, unknown>;
    const id = typeof e.id === 'string' ? e.id.trim() : '';
    const validId = runtimeForm
      ? typeof e.id === 'string' && e.id === id && /^[A-Za-z_][A-Za-z0-9_]{0,31}$/.test(id)
        && !['__proto__', 'prototype', 'constructor'].includes(id)
      : INPUT_ID_RE.test(id);
    if (!validId || seen.has(id)) { log.warn(`input dropped: bad id ${JSON.stringify(e.id)}`); continue; }
    const type = e.type as AgentInputType;
    if (!ALLOWED_INPUT_TYPES.includes(type)) { log.warn(`input ${id} dropped: bad type ${JSON.stringify(e.type)}`); continue; }
    const label = typeof e.label === 'string' ? e.label : id;

    let options: AgentInputOption[] | undefined;
    if (type === 'select' || type === 'multiselect') {
      if (!Array.isArray(e.options) || e.options.length === 0) {
        log.warn(`input ${id} dropped: ${type} needs non-empty options`); continue;
      }
      const optValues = new Set<string>();
      options = [];
      for (const o of e.options) {
        if (!o || typeof o !== 'object') continue;
        const v = typeof (o as any).value === 'string' ? String((o as any).value) : '';
        if (!v || optValues.has(v)) continue;
        optValues.add(v);
        options.push({ value: v, label: typeof (o as any).label === 'string' ? (o as any).label : v });
      }
      if (options.length === 0) { log.warn(`input ${id} dropped: options invalid`); continue; }
    }

    let def: string | number | boolean | string[];
    const fileMultiple = type === 'file' && e.multiple === true;
    if (type === 'text' || type === 'textarea') {
      def = typeof e.default === 'string' ? e.default : '';
    } else if (type === 'number' && runtimeForm && (e.default === undefined || e.default === '')) {
      // An unknown runtime amount is unanswered, not an invented zero.
      def = '';
    } else if (type === 'number') {
      // Allow JS numeric default OR a string that parses to a finite number
      // (LLMs frequently emit `"3"` instead of `3` because of how they
      // serialise mixed-type JSON schemas). Drop the field if the default
      // is truly non-numeric (NaN / "abc" / object) — better to lose the
      // field than persist garbage.
      let n: number | null = null;
      if (typeof e.default === 'number' && Number.isFinite(e.default)) n = e.default;
      else if (typeof e.default === 'string' && e.default.trim() !== '') {
        const parsed = Number(e.default);
        if (Number.isFinite(parsed)) n = parsed;
      }
      if (n === null) { log.warn(`input ${id} dropped: default must be finite number`); continue; }
      def = n;
    } else if (type === 'boolean') {
      // Coerce common boolean reps the LLM emits (`"true"` / `"false"` /
      // `0` / `1`) instead of dropping the field — losing a structural
      // input over a serialisation quirk silently breaks the agent's
      // form schema, which the user sees as "form missing a checkbox".
      let b: boolean;
      if (typeof e.default === 'boolean') b = e.default;
      else if (e.default === 'true' || e.default === 1) b = true;
      else if (e.default === 'false' || e.default === 0) b = false;
      else {
        log.warn(`input ${id}: invalid boolean default ${JSON.stringify(e.default)}, falling back to false`);
        b = false;
      }
      def = b;
    } else if (type === 'select') {
      // The prompt (chat_agent_in_group.md) explicitly allows the runtime
      // form to render an "empty form" (one without a default selection).
      // The old logic dropped the whole field on a missing/invalid
      // default, so all-empty fields → no form rendered → the raw
      // `<agent-input-form>` XML got rendered by markdown as unknown
      // HTML, breaking the user's styling. Graceful fallback: use
      // options[0].value (matching the browser's default-first-option
      // behavior for `<select>`).
      const v = typeof e.default === 'string' ? e.default : '';
      if (v && options!.some((o) => o.value === v)) {
        def = v;
      } else {
        if (v) log.warn(`input ${id}: default ${JSON.stringify(v)} not in options, falling back to first`);
        def = options![0].value;
      }
    } else if (type === 'multiselect') {
      const arr = Array.isArray(e.default) ? e.default.filter((x): x is string => typeof x === 'string') : [];
      const allowed = new Set(options!.map((o) => o.value));
      const filtered = arr.filter((v) => allowed.has(v));
      def = filtered;
    } else if (type === 'directory') {
      // Directory — default is always empty; the user picks via native dialog.
      def = '';
    } else { // file — default is always empty (the model can't pre-pick a file)
      def = fileMultiple ? [] : '';
    }

    const input: AgentInput = { id, label, type, default: def };
    if (typeof e.description === 'string' && e.description) input.description = e.description;
    if (e.required === true) input.required = true;
    if (options) input.options = options;
    if (
      type === 'select'
      && e.default_by_ui_language
      && typeof e.default_by_ui_language === 'object'
      && !Array.isArray(e.default_by_ui_language)
    ) {
      const rawDefaults = e.default_by_ui_language as Record<string, unknown>;
      const uiDefaults: Partial<Record<AgentInputUiLanguage, string>> = {};
      for (const lang of ['zh', 'en', 'ja', 'pt'] as const) {
        const value = rawDefaults[lang];
        if (typeof value === 'string' && options!.some((option) => option.value === value)) {
          uiDefaults[lang] = value;
        }
      }
      if (Object.keys(uiDefaults).length > 0) input.default_by_ui_language = uiDefaults;
    }
    if (typeof e.placeholder === 'string' && e.placeholder) input.placeholder = e.placeholder;
    if (typeof e.min === 'number' && Number.isFinite(e.min)) input.min = e.min;
    if (typeof e.max === 'number' && Number.isFinite(e.max)) input.max = e.max;
    if (type === 'file') {
      if (fileMultiple) input.multiple = true;
      if (typeof e.accept === 'string' && e.accept.trim()) input.accept = e.accept.trim();
    }
    if (type === 'number' && typeof def === 'number') {
      if (typeof input.min === 'number' && def < input.min) { log.warn(`input ${id}: default below min`); }
      if (typeof input.max === 'number' && def > input.max) { log.warn(`input ${id}: default above max`); }
    }

    seen.add(id);
    out.push(input);
  }
  return out;
}

function _plainObj(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null;
}

function _cleanProfileString(v: unknown, max = 320): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const text = String(v).replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max) : text;
}

function _firstProfileString(obj: Record<string, unknown>, keys: string[], max = 320): string {
  for (const k of keys) {
    const v = _cleanProfileString(obj[k], max);
    if (v) return v;
  }
  return '';
}

function _profileStringList(raw: unknown, limit = 16, max = 160): string[] | undefined {
  const arr = Array.isArray(raw) ? raw : [];
  const out: string[] = [];
  for (const item of arr) {
    const text = _cleanProfileString(item, max);
    if (!text) continue;
    out.push(text);
    if (out.length >= limit) break;
  }
  return out.length ? out : undefined;
}

function _profileEntries(raw: unknown, limit = 16): AgentProfileEntry[] | undefined {
  const input = Array.isArray(raw)
    ? raw
    : (_plainObj(raw)
        ? Object.entries(raw as Record<string, unknown>).map(([key, value]) => {
            const obj = _plainObj(value);
            return obj ? { title: key, ...obj } : { title: key, description: value };
          })
        : []);
  const out: AgentProfileEntry[] = [];
  for (const item of input) {
    if (typeof item === 'string' || typeof item === 'number') {
      const title = _cleanProfileString(item, 220);
      if (title) out.push({ title });
    } else {
      const obj = _plainObj(item);
      if (!obj) continue;
      const title = _firstProfileString(obj, ['title', 't', 'name', 'n', 'label', 'k'], 220);
      const description = _firstProfileString(obj, ['description', 'd', 'summary', 'detail', 'body'], 520);
      if (!title && !description) continue;
      const entry: AgentProfileEntry = { title: title || description };
      if (description && description !== entry.title) entry.description = description;
      const tool = _firstProfileString(obj, ['tool', 'skill', 'action'], 120);
      const source = _firstProfileString(obj, ['source', 'from'], 160);
      const scope = _firstProfileString(obj, ['scope', 'visibility'], 120);
      const updatedAt = _firstProfileString(obj, ['updated_at', 'updatedAt', 'when'], 80);
      if (tool) entry.tool = tool;
      if (source) entry.source = source;
      if (scope) entry.scope = scope;
      if (updatedAt) entry.updated_at = updatedAt;
      if (obj.kept === false || obj.enabled === false) entry.kept = false;
      out.push(entry);
    }
    if (out.length >= limit) break;
  }
  return out.length ? out : undefined;
}

function _profileTextList(raw: unknown, limit = 16, max = 220): string[] | undefined {
  const input = Array.isArray(raw)
    ? raw
    : (_plainObj(raw) ? Object.entries(raw as Record<string, unknown>).map(([key, value]) => {
        const obj = _plainObj(value);
        if (!obj) return value ?? key;
        return obj.title ?? obj.name ?? obj.t ?? obj.label ?? obj.description ?? obj.d ?? key;
      }) : []);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of input) {
    let text = _cleanProfileString(item, max);
    if (!text) {
      const obj = _plainObj(item);
      if (!obj || obj.kept === false || obj.enabled === false) continue;
      text = _firstProfileString(obj, ['title', 't', 'name', 'n', 'label', 'k', 'description', 'd', 'summary', 'detail', 'body'], max);
    }
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= limit) break;
  }
  return out.length ? out : undefined;
}

function _profileStats(raw: unknown, limit = 8): AgentProfileStat[] | undefined {
  const arr = Array.isArray(raw) ? raw : [];
  const out: AgentProfileStat[] = [];
  for (const item of arr) {
    const obj = _plainObj(item);
    if (!obj) continue;
    const key = _firstProfileString(obj, ['key', 'k', 'label', 'title'], 80);
    const rawValue = obj.value ?? obj.v ?? obj.count;
    const value = (typeof rawValue === 'number' && Number.isFinite(rawValue))
      ? rawValue
      : _cleanProfileString(rawValue, 80);
    if (!key || value === '') continue;
    const stat: AgentProfileStat = { key, value };
    const unit = _firstProfileString(obj, ['unit', 'u'], 32);
    const label = _firstProfileString(obj, ['label'], 80);
    if (unit) stat.unit = unit;
    if (label && label !== key) stat.label = label;
    out.push(stat);
    if (out.length >= limit) break;
  }
  return out.length ? out : undefined;
}

function _profileRecent(raw: unknown, limit = 8): AgentProfileRecent[] | undefined {
  const arr = Array.isArray(raw) ? raw : [];
  const out: AgentProfileRecent[] = [];
  for (const item of arr) {
    const obj = _plainObj(item);
    if (!obj) continue;
    const title = _firstProfileString(obj, ['title', 't', 'name'], 220);
    if (!title) continue;
    const recent: AgentProfileRecent = { title };
    const when = _firstProfileString(obj, ['when', 'time', 'updated_at', 'updatedAt'], 80);
    const project = _firstProfileString(obj, ['project', 'proj'], 140);
    if (when) recent.when = when;
    if (project) recent.project = project;
    out.push(recent);
    if (out.length >= limit) break;
  }
  return out.length ? out : undefined;
}

function _profileValue(profile: Record<string, unknown>, raw: Record<string, unknown>, keys: string[]): unknown {
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(profile, k)) return profile[k];
  }
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(raw, k)) return raw[k];
  }
  return undefined;
}

function normalizeAgentProfile(raw: AgentRaw | null | undefined): AgentProfile | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const outer = raw as Record<string, unknown>;
  const embedded = _plainObj(raw.profile) || {};
  const profile: AgentProfile = {};

  const role = _cleanProfileString(_profileValue(embedded, outer, ['role']), 140);
  const dispatch = _cleanProfileString(_profileValue(embedded, outer, ['dispatch']), 520);
  if (role) profile.role = role;
  if (dispatch) profile.dispatch = dispatch;

  const knowhow = _profileTextList(
    Object.prototype.hasOwnProperty.call(outer, 'knowhow') ? outer.knowhow : embedded.knowhow,
    16,
  );
  const standards = _profileTextList(
    Object.prototype.hasOwnProperty.call(outer, 'standards') ? outer.standards : embedded.standards,
    16,
  );
  if (knowhow) profile.knowhow = knowhow;
  if (standards) profile.standards = standards;

  const scopeObj = _plainObj(embedded.scope) || {};
  const accepts = _profileStringList(
    scopeObj.accepts ?? scopeObj.accept ?? embedded.doYes ?? outer.doYes,
    16,
  );
  const rejects = _profileStringList(
    scopeObj.rejects ?? scopeObj.reject ?? embedded.doNo ?? outer.doNo,
    16,
  );
  if (accepts || rejects) {
    profile.scope = {};
    if (accepts) profile.scope.accepts = accepts;
    if (rejects) profile.scope.rejects = rejects;
  }

  const stats = _profileStats(_profileValue(embedded, outer, ['stats']), 8);
  const recent = _profileRecent(_profileValue(embedded, outer, ['recent']), 8);
  const assets = _profileStringList(_profileValue(embedded, outer, ['assets']), 12);
  const serving = _profileStringList(_profileValue(embedded, outer, ['serving']), 12);
  if (stats) profile.stats = stats;
  if (recent) profile.recent = recent;
  if (assets) profile.assets = assets;
  if (serving) profile.serving = serving;

  return Object.keys(profile).length ? profile : undefined;
}

function normalizeAgentRuntimeStats(raw: unknown): AgentRuntimeStats | undefined {
  const stats = normalizeAgentRuntimeStatsFile(raw);
  return (
    stats.attempts
    || stats.successes
    || stats.deliveries
    || stats.failures
    || stats.errors
    || stats.total_duration_ms
    || stats.successful_duration_ms
    || stats.updated_at
  )
    ? stats
    : undefined;
}

function normalizeAgentCreatorBinding(value: unknown): AgentCreatorBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as Record<string, unknown>;
  const allowed = new Set(['schemaVersion', 'presetId', 'version', 'manifestDigest', 'materializationRevision']);
  const logicalId = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/;
  if (Object.keys(raw).length !== allowed.size || Object.keys(raw).some((key) => !allowed.has(key))) return null;
  if (raw.schemaVersion !== 1
      || typeof raw.presetId !== 'string' || !logicalId.test(raw.presetId)
      || typeof raw.version !== 'string' || !logicalId.test(raw.version)
      || typeof raw.manifestDigest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(raw.manifestDigest)
      || typeof raw.materializationRevision !== 'string' || !logicalId.test(raw.materializationRevision)) return null;
  return {
    schemaVersion: 1,
    presetId: raw.presetId,
    version: raw.version,
    manifestDigest: raw.manifestDigest,
    materializationRevision: raw.materializationRevision,
  };
}

export function normalizeAgent(raw: AgentRaw | null | undefined, source: AgentSourceInput): Agent | null {
  if (!raw || typeof raw !== 'object' || !raw.agent_id || raw.agent_id === RETIRED_BUILTIN_AGENT_ID) return null;
  // Migrate legacy single-`description` into the matching language slot.
  // Same Chinese-character heuristic as the skill loader; explicit > legacy.
  const legacyDesc = typeof raw.description === 'string' ? raw.description.trim() : '';
  const explicitZh = typeof raw.description_zh === 'string' ? raw.description_zh.trim() : '';
  const explicitEn = typeof raw.description_en === 'string' ? raw.description_en.trim() : '';
  const legacyHasChinese = /[一-鿿]/.test(legacyDesc);
  const agent: Agent = {
    agent_id: raw.agent_id,
    name: typeof raw.name === 'string' ? raw.name : '',
    description_zh: explicitZh || (legacyDesc && legacyHasChinese ? legacyDesc : ''),
    description_en: explicitEn || (legacyDesc && !legacyHasChinese ? legacyDesc : ''),
    workflow: typeof raw.workflow === 'string' ? raw.workflow : '',
    category: typeof raw.category === 'string' ? raw.category : '',
    ...(typeof raw.status === 'string' ? { status: raw.status } : (
      typeof raw.state === 'string' ? { status: raw.state } : {}
    )),
    source: normalizeAgentSource(source),
    created_at: raw.created_at || '',
    updated_at: raw.updated_at || '',
    // Defaults to enabled; overlaid by listAgents / getAgent from the
    // per-user enabled-overrides map. Don't read this field from raw JSON —
    // it is never persisted.
    enabled: true,
  };
  const profile = normalizeAgentProfile(raw);
  if (profile) agent.profile = profile;
  const runtimeStats = normalizeAgentRuntimeStats(raw.runtime_stats);
  if (runtimeStats) agent.runtime_stats = runtimeStats;
  // skill_list is authoring metadata / compatibility state. Anything else
  // (string, object, null) is treated as "unset" so malformed JSON does not
  // produce misleading dependency metadata.
  if (Array.isArray(raw.skill_list)) {
    // `builtin:<name>` (client built-in capability) is a valid ref form that `safeId` rejects;
    // keep well-formed ones so a saved agent does not silently lose them on load.
    agent.skill_list = raw.skill_list.filter(
      (v): v is string => typeof v === 'string' && (safeId(v) || parseBuiltinRef(v) !== null),
    );
  }
  // inputs follows the same three-state convention as skill_list. Only the
  // exact-array branch makes it through; malformed JSON is treated as "unset"
  // rather than "zero", so a corrupted field never silently erases the real
  // schema at read time.
  if (Array.isArray(raw.inputs)) {
    agent.inputs = validateAgentInputs(raw.inputs);
  }
  if (avatars.isKnownIcon(raw.icon)) agent.icon = raw.icon;
  if (avatars.isKnownColor(raw.color)) agent.color = raw.color;
  // enabled_connectors 现在是**运行时权限**（见 tools-adapter.ts 的 actor scope）：
  // 未声明 = 继承 commander 的可见性，声明了 = 收窄到白名单，`[]` = 零连接器。
  // 因此空数组必须**原样保留**——此前 `if (filtered.length)` 会把 `[]` 丢掉，
  // 等于把"禁止全部"规范化成"未声明"，在新语义下反而变成继承全部（fail-open）。
  // 这里仍然过滤非法 id，但保留"用户明确要求空集"这个意图。
  if (Array.isArray(raw.enabled_connectors)) {
    agent.enabled_connectors = raw.enabled_connectors
      .filter((v): v is string => typeof v === 'string')
      .map((v) => v.trim())
      .filter((v) => v.length > 0 && safeId(v));
  }
  // interactive — tolerant boolean coerce (LLMs sometimes emit "true"/"false"
  // strings). Missing/malformed → undefined; downstream readers treat
  // undefined the same as false.
  if (typeof raw.interactive === 'boolean') {
    agent.interactive = raw.interactive;
  } else if (raw.interactive === 'true') {
    agent.interactive = true;
  } else if (raw.interactive === 'false') {
    agent.interactive = false;
  }
  const rt = _normalizeRuntime(raw.runtime);
  if (rt) agent.runtime = rt;
  agent.icon = avatars.assistantAvatarIcon(raw.icon, agent.agent_id, rt);
  // output_format: enum-coerce + legacy alias canonicalization. Missing /
  // unknown collapses to "no field set" (downstream reads default to 'auto').
  const outputFormat = _canonicalOutputFormat(raw.output_format);
  if (outputFormat && outputFormat !== 'auto') {
    agent.output_format = outputFormat;
  }
  // Per-agent execution defaults: loose raw shapes collapse to "no field".
  // A default_model whose provider/model strings are empty would silently
  // break turn resolution, so blank parts drop the whole field.
  const defModel = _normalizeAgentDefaultModel(raw.default_model);
  if (defModel) agent.default_model = defModel;
  if (raw.default_thinking === 'off' || raw.default_thinking === 'low' || raw.default_thinking === 'high') {
    agent.default_thinking = raw.default_thinking;
  }
  agent.interface_contract = normalizeAgentInterfaceContract(raw.interface_contract, rt, outputFormat);
  const interactionMode = normalizeAgentInteractionMode(raw.interaction_mode);
  if (interactionMode) agent.interaction_mode = interactionMode;
  const creatorBinding = normalizeAgentCreatorBinding(raw.creator_binding);
  if (creatorBinding) agent.creator_binding = creatorBinding;
  return agent;
}

/** Coerce a raw `default_model` field. Unknown / partial shapes return null
 *  (= drop the field; the agent follows the global default entry). */
function _normalizeAgentDefaultModel(raw: unknown): { provider: string; model: string } | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const provider = typeof r.provider === 'string' ? r.provider.trim() : '';
  const model = typeof r.model === 'string' ? r.model.trim() : '';
  if (!provider || !model) return null;
  return { provider, model };
}

/** Validate / coerce a raw `runtime` field. Unknown shapes return null
 *  (= drop the field; the agent falls back to the in-process default).
 *  Kept loose on purpose: front-end and edit-prompt may both write here
 *  and a malformed value mustn't poison reads. */
function _normalizeRuntime(raw: unknown): AgentRuntime | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const kind = r.kind;
  if (kind === 'in_process') return { kind: 'in_process' };
  if (kind !== 'cli' && kind !== 'p3394-gateway') return null;
  const cli = typeof r.cli === 'string' ? r.cli.trim() : '';
  if (!cli) return null;
  // 第二期通道收口：legacy 直连 `cli` runtime 一律读回为网关型——外接只有
  // 一条执行路径（P3394 网关）。磁盘迁移见 _migrateLegacyCliRuntime。
  const out: AgentRuntime = { kind: 'p3394-gateway', cli };
  if (typeof r.model === 'string' && r.model.trim()) out.model = r.model.trim();
  if (Array.isArray(r.custom_args)) {
    const args = r.custom_args.filter((s): s is string => typeof s === 'string');
    if (args.length) out.custom_args = args;
  }
  if (typeof r.cli_provider_id === 'string' && r.cli_provider_id.trim().startsWith('cp:')) {
    out.cli_provider_id = r.cli_provider_id.trim();
  }
  // 自定义参数模板声明（「声明即生效」通道）：spawn 网关时注入
  // P3394_AGENT_MODEL_ARGS / P3394_AGENT_EFFORT_ARGS——任意外接智能体
  // （预设之外）接入即可控模型与强度。模板必须含 {model}/{effort} 占位。
  if (typeof r.model_args === 'string' && r.model_args.includes('{model}')) {
    out.model_args = r.model_args.trim().slice(0, 200);
  }
  if (typeof r.effort_args === 'string' && r.effort_args.includes('{effort}')) {
    out.effort_args = r.effort_args.trim().slice(0, 200);
  }
  return out;
}

/** True when this CLI is a coding agent (claude code / codex). Coding
 *  agents are dispatched with a per-conversation project directory as
 *  cwd instead of the user workspace; the chip in the conversation
 *  surface lets the user set it. Single source of truth for both UI
 *  visibility and dispatch routing. */
export const CODING_CLIS = new Set<string>(['claude', 'codex', 'workbuddy']);
export function cliIsCodingAgent(cli: string | undefined): boolean {
  return !!cli && CODING_CLIS.has(cli);
}

/** True when this agent runs via a local CLI rather than in-process
 *  core-agent. Single source of truth — group_chat / chats / renderer
 *  all import this rather than re-checking `runtime?.kind` directly.
 *  G-19（兼容期结束）：legacy `cli` 直连已删除（读回即迁移为
 *  p3394-gateway，见 _migrateLegacyRuntime），本判定与
 *  isP3394GatewayAgent 等价，保留为语义别名。 */
export function isCliAgent(agent: Pick<Agent, 'runtime'> | null | undefined): boolean {
  return !!agent && agent.runtime?.kind === 'p3394-gateway';
}

/** True when this agent is a P3394-managed external agent (dispatch goes
 *  through the bridge outbound hub instead of a direct CLI spawn). */
export function isP3394GatewayAgent(agent: Pick<Agent, 'runtime'> | null | undefined): boolean {
  return !!agent && agent.runtime?.kind === 'p3394-gateway';
}

function _agentContractOutput(outputFormat: ReturnType<typeof _canonicalOutputFormat>): AgentInterfaceContract['io']['output'] {
  return outputFormat === 'artifact' ? 'final_message_with_artifacts' : 'final_message';
}

function deriveAgentInterfaceContract(
  runtime: AgentRuntime | null | undefined,
  outputFormat: ReturnType<typeof _canonicalOutputFormat>,
): AgentInterfaceContract {
  if (runtime?.kind === 'cli' || runtime?.kind === 'p3394-gateway') {
    return {
      version: 1,
      role: 'external_expert',
      runtime: runtime.kind === 'p3394-gateway'
        ? { kind: 'p3394-gateway', cli: runtime.cli }
        : { kind: 'cli', cli: runtime.cli },
      io: { input: 'task_message', output: _agentContractOutput(outputFormat) },
      governance: {
        session_role: 'participant_only',
        data_scope: 'visibility_slice_with_workspace',
        uses_mate_skills: false,
        records_process: true,
        records_tool_evidence: true,
      },
    };
  }
  return {
    version: 1,
    role: 'cogseed_core',
    runtime: { kind: 'in_process' },
    io: { input: 'task_message', output: _agentContractOutput(outputFormat) },
    governance: {
      session_role: 'owner_capable',
      data_scope: 'visibility_slice_with_workspace',
      uses_mate_skills: true,
      records_process: true,
      records_tool_evidence: true,
    },
  };
}

function normalizeAgentInterfaceContract(
  raw: unknown,
  runtime: AgentRuntime | null | undefined,
  outputFormat: ReturnType<typeof _canonicalOutputFormat>,
): AgentInterfaceContract {
  const derived = deriveAgentInterfaceContract(runtime, outputFormat);
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null;
  if (!obj || obj.version !== 1) return derived;
  const io = obj.io && typeof obj.io === 'object' && !Array.isArray(obj.io) ? obj.io as Record<string, unknown> : {};
  return {
    ...derived,
    io: {
      input: 'task_message',
      output: io.output === 'final_message_with_artifacts' ? 'final_message_with_artifacts' : derived.io.output,
    },
  };
}

interface AgentRuntimeLocalConfig {
  personal_dirs?: Record<string, string>;
  version: 1;
  project_dirs: Record<string, { path: string; updated_at?: string }>;
}

export interface AgentCliProjectDirInfo {
  agent_id: string;
  is_coding: boolean;
  /** `workspace` means no per-agent override; `custom` means the user picked a directory. */
  mode: 'workspace' | 'custom';
  /** Display path. For a missing custom dir this remains the selected path. */
  path: string;
  /** Actual cwd used by dispatch. Falls back to workspace when a custom dir vanished. */
  effective_path: string;
  workspace_path: string;
  custom_path?: string;
  exists: boolean;
}

function _emptyAgentRuntimeConfig(): AgentRuntimeLocalConfig {
  return { version: 1, project_dirs: {} };
}

function _readAgentRuntimeConfig(uid: string): AgentRuntimeLocalConfig {
  const file = userAgentRuntimeConfigFile(uid);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const out = _emptyAgentRuntimeConfig();
    if (raw.personal_dirs && typeof raw.personal_dirs === 'object') {
      out.personal_dirs = Object.fromEntries(Object.entries(raw.personal_dirs)
        .filter(([id, dir]) => safeId(id) && typeof dir === 'string' && path.isAbsolute(dir as string))) as Record<string, string>;
    }
    const dirs = raw && typeof raw === 'object' ? (raw as any).project_dirs : null;
    if (dirs && typeof dirs === 'object') {
      for (const [agentId, entry] of Object.entries(dirs)) {
        if (!safeId(agentId) || !entry || typeof entry !== 'object') continue;
        const p = typeof (entry as any).path === 'string' ? (entry as any).path.trim() : '';
        if (!p) continue;
        out.project_dirs[agentId] = {
          path: path.resolve(p),
          ...(typeof (entry as any).updated_at === 'string' ? { updated_at: (entry as any).updated_at } : {}),
        };
      }
    }
    return out;
  } catch {
    return _emptyAgentRuntimeConfig();
  }
}

function _writeAgentRuntimeConfig(uid: string, cfg: AgentRuntimeLocalConfig): void {
  const file = userAgentRuntimeConfigFile(uid);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function _deleteAgentRuntimeConfigEntry(uid: string, agentId: string): void {
  const cfg = _readAgentRuntimeConfig(uid);
  if (!Object.prototype.hasOwnProperty.call(cfg.project_dirs, agentId) && !cfg.personal_dirs?.[agentId]) return;
  delete cfg.project_dirs[agentId];
  if (cfg.personal_dirs) delete cfg.personal_dirs[agentId];
  _writeAgentRuntimeConfig(uid, cfg);
}

function _dirExists(dirPath: string): boolean {
  try { return fs.statSync(dirPath).isDirectory(); }
  catch { return false; }
}

/** Resolve the per-agent project directory shown on the detail page and
 *  used to initialise each conversation's coding cwd. Stored overrides are
 *  local-only because absolute paths are machine-specific. Missing config =
 *  effective workspace for the conversation/project scope. */
export function getCliProjectDirInfoForAgent(
  userId: string,
  agent: Pick<Agent, 'agent_id' | 'runtime'>,
  projectId?: string,
): AgentCliProjectDirInfo {
  const workspacePath = getWorkspacePath(userId, projectId);
  const cli = agent.runtime?.kind === 'cli' || agent.runtime?.kind === 'p3394-gateway'
    ? agent.runtime.cli
    : '';
  const isCoding = cliIsCodingAgent(cli);
  const entry = isCoding ? _readAgentRuntimeConfig(userId).project_dirs[agent.agent_id] : undefined;
  const customPath = entry?.path ? path.resolve(entry.path) : '';
  const customExists = !!customPath && _dirExists(customPath);
  return {
    agent_id: agent.agent_id,
    is_coding: isCoding,
    mode: customPath ? 'custom' : 'workspace',
    path: customPath || workspacePath,
    effective_path: customExists ? customPath : workspacePath,
    workspace_path: workspacePath,
    ...(customPath ? { custom_path: customPath } : {}),
    exists: customPath ? customExists : true,
  };
}

export async function getAgentCliProjectDirInfo(
  userId: string,
  agentId: string,
  projectId?: string,
): Promise<AgentCliProjectDirInfo | null> {
  if (!safeId(agentId)) return null;
  const agent = await getAgentForUser(userId, agentId);
  if (!agent) return null;
  return getCliProjectDirInfoForAgent(userId, agent, projectId);
}

/** Set or clear the detail-page project directory for an external coding
 *  agent. `dirPath=''` clears the override and returns to workspace mode. */
export async function setAgentCliProjectDir(
  userId: string,
  agentId: string,
  dirPath: string,
): Promise<AgentCliProjectDirInfo | null> {
  if (!safeId(agentId)) return null;
  const agent = await getAgentForUser(userId, agentId);
  if (!agent) return null;
  const cli = agent.runtime?.kind === 'cli' || agent.runtime?.kind === 'p3394-gateway'
    ? agent.runtime.cli
    : '';
  if (!cliIsCodingAgent(cli)) {
    const err: any = new Error('agent is not an external coding agent');
    err.code = 'E_AGENT_NOT_CODING_CLI';
    throw err;
  }

  const cfg = _readAgentRuntimeConfig(userId);
  const trimmed = String(dirPath || '').trim();
  if (!trimmed) {
    delete cfg.project_dirs[agentId];
  } else {
    const resolved = path.resolve(trimmed);
    if (!_dirExists(resolved)) {
      const err: any = new Error(t('errors.dir_not_exists'));
      err.code = 'E_DIR_NOT_EXISTS';
      throw err;
    }
    cfg.project_dirs[agentId] = { path: resolved, updated_at: nowIso() };
  }
  _writeAgentRuntimeConfig(userId, cfg);
  return getCliProjectDirInfoForAgent(userId, agent);
}

const AGENT_CATALOG_CACHE_VERSION = 2;
const AGENT_ENRICHED_CACHE_TTL_MS = 2_000;

interface AgentListCache { uid: string; stamp: string; data: Agent[] }
interface AgentEnrichedCache { specs: Agent[]; uid: string; expiresAt: number; data: Agent[] }
let _agentListCache: AgentListCache | null = null;
let _agentEnrichedCache: AgentEnrichedCache | null = null;

function _agentCatalogCacheFile(userId = getActiveUserId()): string {
  return userAgentCatalogCacheFile(userId);
}

function _readPersistedAgentCatalog(userId: string, stamp: string): Agent[] | null {
  try {
    const raw = JSON.parse(fs.readFileSync(_agentCatalogCacheFile(userId), 'utf8'));
    if (raw?.version !== AGENT_CATALOG_CACHE_VERSION || !Array.isArray(raw.data)) return null;
    // C5/N-06：目录缓存按**客户端版本**失效 —— 升级后必须重取，否则新客户端会继续
    // 用旧版本拉到的目录（内容与客户端不同步）。
    if (raw?.appVersion !== currentAppVersion()) return null;
    if (raw.stamp !== stamp) {
      // Keep the last known-good snapshot when a source file was only left
      // malformed (the established cache contract); valid rewrites still
      // invalidate because their files are parseable and carry a new stamp.
      if (!_hasMalformedAgentSource(userId)) return null;
    }
    // Display policy can change in a local build without changing appVersion
    // or source files. Reproject icons on cache reads, retaining the established
    // last-known-good snapshot contract and every non-visual field.
    return (raw.data as Agent[]).filter(agent => agent.agent_id !== RETIRED_BUILTIN_AGENT_ID).map(agent => ({ ...agent,
      icon: avatars.assistantAvatarIcon(agent.icon, agent.agent_id, agent.runtime),
    }));
  } catch {
    return null;
  }
}

function _hasMalformedAgentSource(userId: string): boolean {
  for (const dir of [userAgentsDir(userId), userMarketplaceAgentsDir(userId)]) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'));
    } catch { continue; }
    for (const entry of entries) {
      // 没有 agent.json 的目录不是 Agent 源（例如 cloud/agents/<id>/ 只放运行统计与 meta），
      // 与 `_listAgentSpecs` 的扫描规则一致跳过；否则会被误判为损坏，让目录缓存一直停在旧快照。
      const file = path.join(dir, entry.name, 'agent.json');
      if (!fs.existsSync(file)) continue;
      try { JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch { return true; }
    }
  }
  return false;
}

function _writePersistedAgentCatalog(userId: string, stamp: string, data: Agent[]): void {
  try {
    writeJsonSync(_agentCatalogCacheFile(userId), {
      version: AGENT_CATALOG_CACHE_VERSION,
      appVersion: currentAppVersion(),
      stamp,
      data,
    });
  } catch (err) {
    log.warn(`agent catalog cache write failed: ${(err as Error).message}`);
  }
}

function _invalidateAgentListCache(opts: { markDirty?: boolean } = {}): void {
  _invalidateAgentListCacheForUser(getActiveUserId(), opts);
}

function _invalidateAgentListCacheForUser(userId: string, opts: { markDirty?: boolean } = {}): void {
  _agentListCache = null;
  _agentEnrichedCache = null;
  try { fs.rmSync(_agentCatalogCacheFile(userId), { force: true }); } catch { /* cache is best-effort */ }
  if (opts.markDirty === false) return;
  // Notify the sync engine (lazy-require — stripped in the open-source build builds). Every cache-invalidate
  // is also a disk-mutation point, so co-locating the dirty signal here covers all the
  // existing call sites without sprinkling sync calls across the file. The relPath here is
  // informational only — the engine ignores it and walks `cloud/` itself.
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports, global-require
    const sync = null as { markDirty?: (domain: string, relPath: string) => void };
    sync?.markDirty?.('agents', 'cloud/agents');
  } catch { /* features/sync stripped */ }
}

/** Public re-export of `_invalidateAgentListCache` for cross-module callers (sync engine).
 *  **Why exposed**: `listAgents` caches the disk spec list keyed on the two source dirs'
 *  `mtimeMs`. Local create/update/delete go through this module and call `_invalidateAgentListCache`
 *  inline. But the sync engine writes (and `unlink`s) files directly under `<uid>/cloud/agents/<aid>/`,
 *  which updates the AGENT dir's mtime but NOT the parent (`CUSTOM_AGENTS_DIR`). The parent's
 *  mtime stays unchanged, the cache stamp stays valid, and `listAgents` returns ghosts of the
 *  agents sync just deleted. The sync bridge calls this so the next `listAgents` re-scans. */
export function invalidateAgentListCache(): void {
  _invalidateAgentListCache({ markDirty: false });
}

export function invalidateAgentListCacheForUser(userId: string): void {
  if (safeId(userId)) _invalidateAgentListCacheForUser(userId, { markDirty: false });
}

/** Drop only the in-memory list cache. Marketplace reconcile updates live under
 *  `<uid>/local/marketplace/agents`, not cloud-synced custom agents, so it must not mark the
 *  `agents` sync domain dirty just to make the next list call re-read disk. */
export function clearAgentListCache(): void {
  _invalidateAgentListCache({ markDirty: false });
}

export function clearAgentListCacheForUser(userId: string): void {
  if (safeId(userId)) _invalidateAgentListCacheForUser(userId, { markDirty: false });
}

// Installed only by the desktop bridge. Keep catalog and lifecycle locks
// outside transport startup, including when a peer projects its own agent.
let gatewayCatalogChanged: ((userId: string, created?: boolean) => Promise<void>) | undefined;
export function setGatewayCatalogListener(listener: typeof gatewayCatalogChanged): void {
  gatewayCatalogChanged = listener;
}

/** Restores bypass ordinary create/update hooks and must be dispatchable
 * as soon as the restore receipt reaches the renderer. */
export async function refreshRestoredAgentCatalog(userId: string): Promise<void> {
  invalidateAgentListCacheForUser(userId);
  await gatewayCatalogChanged?.(userId);
}

/** Toggle the active user's enabled override for an agent. Wrapping the
 *  raw setter so the IPC handler stays one-line and the per-uid resolution
 *  happens here. The disk-spec cache doesn't need invalidating (enabled is
 *  overlaid outside it), but we no-op'd that explicitly to avoid surprise. */
export async function setAgentEnabledForActiveUser(agentId: string, enabled: boolean): Promise<void> {
  await setAgentEnabledForUser(getActiveUserId(), agentId, enabled);
}

export async function setAgentEnabledForUser(userId: string, agentId: string, enabled: boolean): Promise<void> {
  if (!safeId(userId) || !safeId(agentId)) return;
  await setAgentEnabled(userId, agentId, enabled);
  await gatewayCatalogChanged?.(userId);
}

function _agentDirStamp(userId = getActiveUserId()): string {
  let stamp = '';
  for (const d of [userAgentsDir(userId), userMarketplaceAgentsDir(userId)]) {
    try { stamp += `${d}:${fs.statSync(d).mtimeMs};`; }
    catch { stamp += `${d}:0;`; }
  }
  return stamp;
}

function _persistedAgentCatalogStamp(userId = getActiveUserId()): string {
  let stamp = _agentDirStamp(userId);
  for (const d of [userAgentsDir(userId), userMarketplaceAgentsDir(userId)]) {
    try {
      const entries = fs.readdirSync(d, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const file = path.join(d, entry.name, 'agent.json');
        try { stamp += `${entry.name}:${fs.statSync(file).mtimeMs};`; }
        catch { stamp += `${entry.name}:0;`; }
      }
    } catch { /* missing source directory is represented by the base stamp */ }
  }
  return stamp;
}

function _childDirectoryIds(dir: string): Set<string> {
  try {
    return new Set(fs.readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name));
  } catch {
    return new Set();
  }
}

function _enrichAgentSpecs(uid: string, specs: Agent[]): Promise<Agent[]> {
  if (
    _agentEnrichedCache
    && _agentEnrichedCache.uid === uid
    && _agentEnrichedCache.specs === specs
    && _agentEnrichedCache.expiresAt > Date.now()
  ) {
    return Promise.resolve(_agentEnrichedCache.data);
  }
  return _skillSpecsForDisplay(uid).then((displaySkillSpecs) => {
    // Most installed agents live under local/marketplace and have neither
    // memory nor runtime stats. Two directory reads identify the sparse set
    // that can have overlays, avoiding two failed file opens per catalog row.
    const cloudAgentIds = _childDirectoryIds(userAgentsDir(uid));
    const memoryAgentIds = _childDirectoryIds(path.join(userMemoryDir(uid), 'agents'));
    const data = specs
      .map((agent) => _withDisplaySkillRefs(agent, displaySkillSpecs))
      .map((agent) => (
        cloudAgentIds.has(agent.agent_id) || memoryAgentIds.has(agent.agent_id)
          ? _withAgentMemoryEntries(uid, agent)
          : agent
      ))
      .map((agent) => (
        cloudAgentIds.has(agent.agent_id) ? _withAgentRuntimeStats(uid, agent) : agent
      ));
    _agentEnrichedCache = {
      specs,
      uid,
      expiresAt: Date.now() + AGENT_ENRICHED_CACHE_TTL_MS,
      data,
    };
    return data;
  });
}

/** Read the normalized catalog specs once. Full listings add mutable display
 * overlays below; chat-startup summaries deliberately do not. */
/**
 * 第二期通道收口：把磁盘上 legacy `runtime.kind === 'cli'` 的 agent.json
 * 一次性迁移为 p3394-gateway。原始内容备份为 `agent.json.pre-gateway.bak`
 * （不覆盖已有备份，可手工回滚）；迁移失败时仅内存升级，不阻塞列表。
 */
async function _migrateLegacyCliRuntime(userId: string, file: string, raw: AgentRaw): Promise<AgentRaw> {
  const rt = raw.runtime as { kind?: string } | null | undefined;
  if (!rt || typeof rt !== 'object' || rt.kind !== 'cli') return raw;
  return fileEditLock(userAgentsDir(userId)).runExclusive(async () => {
    // A list may have captured this snapshot before an edit completed. Never
    // restore its stale runtime over the current binding during migration.
    let current: AgentRaw;
    try { current = await readJson<AgentRaw>(file, { strict: true }); }
    catch (error) {
      log.warn('legacy cli runtime reread failed; retaining memory snapshot', { error: (error as Error).message });
      return raw;
    }
    const currentRuntime = current.runtime as { kind?: string } | null | undefined;
    if (!currentRuntime || currentRuntime.kind !== 'cli') return current;
    const backup = `${file}.pre-gateway.bak`;
    const upgraded: AgentRaw = {
      ...current,
      runtime: { ...currentRuntime, kind: 'p3394-gateway' },
      updated_at: new Date().toISOString(),
    };
    try {
      if (!fs.existsSync(backup)) await fsp.copyFile(file, backup);
      await fsp.writeFile(file, JSON.stringify(upgraded, null, 2) + '\n', 'utf8');
      log.info('migrated legacy cli runtime to p3394-gateway', { file });
      return upgraded;
    } catch (err) {
      log.warn('legacy cli runtime migration failed; in-memory upgrade only', {
        file,
        error: (err as Error).message,
      });
      return upgraded;
    }
  });
}

async function _listAgentSpecs(userId = getActiveUserId()): Promise<Agent[]> {  const stamp = _agentDirStamp(userId);
  let specs: Agent[];
  if (_agentListCache && _agentListCache.uid === userId && _agentListCache.stamp === stamp) {
    specs = _agentListCache.data;
  } else {
    const persisted = _readPersistedAgentCatalog(userId, _persistedAgentCatalogStamp(userId));
    if (persisted) {
      specs = persisted;
    } else {
      specs = [];
      const seen = new Set<string>();
      const sources: Array<[AgentSource, string]> = [['marketplace', userMarketplaceAgentsDir(userId)], ['custom', userAgentsDir(userId)]];
      for (const [source, dir] of sources) {
        if (!fs.existsSync(dir)) continue;
        const entries = (await fsp.readdir(dir, { withFileTypes: true }))
          .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
          .sort((a, b) => a.name.localeCompare(b.name));
        for (const e of entries) {
          if (e.name === RETIRED_BUILTIN_AGENT_ID) continue;
          const full = path.join(dir, e.name, 'agent.json');
          if (!fs.existsSync(full)) continue;
          let data: AgentRaw;
          try { data = await readJson<AgentRaw>(full); } catch { continue; }
          data = await _migrateLegacyCliRuntime(userId, full, data);
          const norm = normalizeAgent(data, source);
          if (!norm) continue;
          if (isMarketplaceSource(source)) {
            // Marketplace-installed agents carry `_install.json` with version + freshness.
            // Author uid may also be present there for install/reconcile compatibility, but the
            // global UI intentionally does not surface it.
            _applyMarketplaceInstallMeta(norm, path.join(dir, e.name));
          }
          if (seen.has(norm.agent_id)) {
            if (source === 'custom') {
              log.warn(`id conflict: marketplace and custom both define "${norm.agent_id}" — marketplace wins, rename one`);
            }
            continue;
          }
          seen.add(norm.agent_id);
          specs.push(norm);
        }
      }
      _writePersistedAgentCatalog(userId, _persistedAgentCatalogStamp(userId), specs);
    }
    _agentListCache = { uid: userId, stamp, data: specs };
    _agentEnrichedCache = null;
  }
  return specs;
}

/** Proof-only snapshot: raw reads + existing pure normalization/metadata.
 * Never use the ordinary loader here: its directory-mtime cache may predate
 * an in-place edit, and a cache miss may migrate legacy files or persist a
 * catalog. No enrichment/private-memory reads or normal cache mutation. */
async function _readAgentSpecsForProof(userId: string, proof: ReadInputProof, agentId?: string): Promise<Agent[]> {
  const specs: Agent[] = []; const seen = new Set<string>();
  const sources: Array<[AgentSource,string]> = [['marketplace',userMarketplaceAgentsDir(userId)],['custom',userAgentsDir(userId)]];
  for (const [source,dir] of sources) {
    // A sealed lookup for one native owner observes both precedence paths,
    // including absence, without making unrelated catalog entries authority.
    if (!agentId) proof.directory(dir);
    if (!agentId && !fs.existsSync(dir)) continue;
    const entries=agentId ? [{name:agentId}] : (await fsp.readdir(dir,{withFileTypes:true})).filter(e=>e.isDirectory()&&!e.name.startsWith('.')).sort((a,b)=>a.name.localeCompare(b.name));
    for (const entry of entries) {
      const file=path.join(dir,entry.name,'agent.json');proof.file(file);
      if (!fs.existsSync(file)) continue;
      let raw: AgentRaw;try {raw=await readJson<AgentRaw>(file);} catch {continue;}
      const agent=normalizeAgent(raw,source);
      if (!agent || seen.has(agent.agent_id)) continue;
      if (isMarketplaceSource(source)) {proof.file(path.join(dir,entry.name,'_install.json'));_applyMarketplaceInstallMeta(agent,path.join(dir,entry.name));}
      seen.add(agent.agent_id);specs.push(agent);
    }
  }
  proof.assertCurrent();return specs;
}

export interface AgentAvailabilitySpec {
  /** Pure-normalized catalog entry, including the per-user enable override. */
  agent: Agent;
  /** Raw `agent.json` carried a `creator_binding` key, even when the display
   * normalizer dropped a malformed value. Dispatch policy decides from the raw
   * field, so availability must too. */
  raw_creator_binding: boolean;
  /** Raw `agent.json` tombstone reason written by version migration
   * (`cli-runtime-retired`). Display normalization drops it, but bridge
   * reconciliation needs to tell a migration tombstone apart from a deliberate
   * user disable so a retired legacy CLI agent cannot block re-connecting the
   * CLI from the external-agents page. */
  raw_disabled_reason?: string;
  /** The per-user enable file is either readable or not verifiable. A corrupt
   * file must not silently re-enable a stopped assistant. */
  enable_state: 'known' | 'unverifiable';
}

/**
 * Read-only availability snapshot for the collaboration picker.
 *
 * Same raw files and pure normalization as `_readAgentSpecsForProof`, but
 * without a sealed proof requirement: it never migrates legacy `cli` runtimes,
 * never persists the catalog cache and never mutates the list caches. An
 * availability query is a UI read; it must not rewrite `agent.json`.
 * Optional IDs constrain original directory names before normalization. Proof
 * reads also require matching raw identities and valid present install state;
 * they observe inputs before reading and never use a migrating/cache loader.
 */
export async function listAgentAvailabilitySpecsForUser(
  userId: string,
  options: { agentIds?: ReadonlySet<string>; proof?: ReadInputProof } = {},
): Promise<AgentAvailabilitySpec[]> {
  if (!safeId(userId)) return [];
  const rows: Array<{ agent: Agent; raw_creator_binding: boolean; raw_disabled_reason?: string }> = [];
  const seen = new Set<string>();
  const sources: Array<[AgentSource, string]> = [
    ['marketplace', userMarketplaceAgentsDir(userId)],
    ['custom', userAgentsDir(userId)],
  ];
  for (const [source, dir] of sources) {
    options.proof?.directory(dir);
    let entries: fs.Dirent[];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
    for (const entry of entries.filter(e => e.isDirectory() && !e.name.startsWith('.')).sort((a, b) => a.name.localeCompare(b.name))) {
      // A constrained ownership read selects original directory identities
      // before normalization; aliases cannot manufacture a missing owner.
      if (options.agentIds && !options.agentIds.has(entry.name)) continue;
      const definition = path.join(dir, entry.name, 'agent.json');
      options.proof?.file(definition);
      let raw: AgentRaw;
      try { raw = await readJson<AgentRaw>(definition, { strict: !!options.proof }); }
      catch (error) { if (options.agentIds) throw error; continue; }
      if ((options.proof || options.agentIds) && (!raw || raw.agent_id !== entry.name)) {
        if (options.agentIds) throw new Error('invalid original agent directory identity');
        continue;
      }
      const agent = normalizeAgent(raw, source);
      if (!agent || seen.has(agent.agent_id)) continue;
      if (isMarketplaceSource(source)) {
        options.proof?.file(path.join(dir, entry.name, '_install.json'));
        _applyMarketplaceInstallMeta(agent, path.join(dir, entry.name), !!options.proof);
      }
      seen.add(agent.agent_id);
      rows.push({
        agent,
        raw_creator_binding: Object.prototype.hasOwnProperty.call(raw, 'creator_binding'),
        ...(typeof raw.disabled_reason === 'string' ? { raw_disabled_reason: raw.disabled_reason } : {}),
      });
    }
  }
  // Same stable external identity selection as the dispatch/selectable catalog:
  // one winner per gateway CLI (marketplace first, then created_at, then id).
  const selected = new Set(selectStableAgentSpecs(rows.map((row) => row.agent)).map((agent) => agent.agent_id));
  options.proof?.file(userComponentEnabledFile(userId));
  const enable = await inspectAgentEnabledOverrides(userId);
  const disabled = enable.state === 'ok'
    ? new Set(Object.entries(enable.overrides).filter(([, value]) => value === false).map(([id]) => id))
    : new Set<string>();
  const result = rows.filter((row) => selected.has(row.agent.agent_id)).map((row) => {
    if (enable.state === 'ok') {
      row.agent.enabled = _effectiveEnabled(row.agent, disabled);
      if (_hubDisabled(row.agent)) row.agent.hub_disabled = true;
    }
    return {
      agent: row.agent,
      raw_creator_binding: row.raw_creator_binding,
      ...(row.raw_disabled_reason ? { raw_disabled_reason: row.raw_disabled_reason } : {}),
      enable_state: enable.state === 'ok' ? 'known' as const : 'unverifiable' as const,
    };
  });
  options.proof?.assertCurrent();
  return result;
}

/** The chat-first renderer needs identities for mentions, actor labels and
 * avatars — not workflows, profiles, memory entries or skill metadata. Keep
 * that startup IPC payload intentionally small; the full list remains the
 * Agents-tab contract. */
const selectableCatalogs = new WeakMap<Agent[], Agent[]>();

/** Non-destructive compatibility projection. Raw specs remain addressable by
 * ID for historical conversations. Disabled state never picks a different
 * duplicate (otherwise disabling a member could reveal another enabled one).
 * Marketplace source precedence is retained; within a source the oldest stable
 * identity wins. Cache the array by raw snapshot to preserve enrichment TTLs. */
export function selectStableAgentSpecs(specs: Agent[]): Agent[] {
  const byCli = new Map<string, Agent>();
  const ordered = [...specs].sort((a, b) =>
    Number(b.source === 'marketplace') - Number(a.source === 'marketplace')
    || (a.created_at || '\uffff').localeCompare(b.created_at || '\uffff')
    || a.agent_id.localeCompare(b.agent_id));
  for (const agent of ordered) {
    if (agent.runtime?.kind === 'p3394-gateway' && !byCli.has(agent.runtime.cli)) {
      byCli.set(agent.runtime.cli, agent);
    }
  }
  const selected = specs.filter(agent => agent.runtime?.kind !== 'p3394-gateway'
    || byCli.get(agent.runtime.cli) === agent);
  return selected;
}
const _selectAgentSpecs = selectStableAgentSpecs;
async function _listSelectableAgentSpecs(userId: string, proof?: ReadInputProof, proofAgentId?: string): Promise<Agent[]> {
  if (proof) return _selectAgentSpecs(await _readAgentSpecsForProof(userId,proof,proofAgentId));
  const specs = await _listAgentSpecs(userId);
  const cached = selectableCatalogs.get(specs);
  if (cached) return cached;
  const selected = _selectAgentSpecs(specs);
  selectableCatalogs.set(specs, selected);
  return selected;
}

export type AgentSummary = Pick<
  Agent,
  'agent_id' | 'name' | 'source' | 'icon' | 'color' | 'category' | 'runtime' | 'interaction_mode'
> & { enabled: boolean };

/** Minimal data needed for global agent search. This deliberately avoids the
 * full-list enrichments (workflow display skills, memory and runtime stats). */
export type AgentSearchListing = Pick<
  Agent,
  'agent_id' | 'name' | 'source' | 'description_zh' | 'description_en' | 'interaction_mode'
> & { enabled: boolean };

/** Reception-only identity projection. Scan the same source order and apply
 * the same normalization/enabled rules as the ordinary catalog — including the
 * read-only `_install.json` overlay, so a Hub-side disable of an installed
 * agent cannot leave it offered here — without peer reconciliation, legacy file
 * migration, enrichments or persisted caches. */
export async function listReceptionAgentsReadOnly(userId: string): Promise<Pick<Agent, 'agent_id' | 'name'>[]> {
  if (!safeId(userId)) return [];
  const { agents: disabledAgentIds } = readDisabledSets(userId);
  const seen = new Set<string>();
  const rows: Pick<Agent, 'agent_id' | 'name'>[] = [];
  const sources: Array<[AgentSource, string]> = [
    ['marketplace', userMarketplaceAgentsDir(userId)], ['custom', userAgentsDir(userId)],
  ];
  for (const [source, dir] of sources) {
    let entries: fs.Dirent[];
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries.filter(e => e.isDirectory() && !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name))) {
      let agent: Agent | null;
      try { agent = normalizeAgent(await readJson<AgentRaw>(path.join(dir, entry.name, 'agent.json')), source); }
      catch { continue; }
      if (!agent || seen.has(agent.agent_id)) continue;
      // Hub governance only rewrites `_install.json`; eligibility has to see the
      // same overlay the ordinary catalog applies, or setup offers an assistant
      // that confirmation later rejects. Read-only: never reconcile or migrate.
      if (isMarketplaceSource(source)) _applyMarketplaceInstallMeta(agent, path.join(dir, entry.name));
      // Reserve identity before eligibility filtering: a disabled marketplace
      // definition must not be replaced by a custom duplicate of that identity.
      seen.add(agent.agent_id);
      // Same admission caliber as reception confirmation
      // (`resolveReceptionAssistant`): disabled, management-only and external
      // runtimes are all refused there, so none may be offered here as a
      // reception assistant.
      if (!_effectiveEnabled(agent, disabledAgentIds)
        || agent.interaction_mode === 'management_only'
        || isCliAgent(agent)) continue;
      rows.push({ agent_id: agent.agent_id, name: agent.name });
    }
  }
  return rows;
}

export async function listAgentSummariesForUser(userId: string): Promise<AgentSummary[]> {
  if (!safeId(userId)) return [];
  const specs = await _listSelectableAgentSpecs(userId);
  const { agents: disabledAgentIds } = readDisabledSets(userId);
  return specs.map((agent) => ({
    agent_id: agent.agent_id,
    name: agent.name,
    source: agent.source,
    icon: agent.icon,
    color: agent.color,
    category: agent.category,
    runtime: agent.runtime,
    interaction_mode: agent.interaction_mode,
    enabled: _effectiveEnabled(agent, disabledAgentIds),
  }));
}

export async function listAgentSummaries(): Promise<AgentSummary[]> {
  return listAgentSummariesForUser(getActiveUserId());
}

export async function listAgentSearchListingsForUser(userId: string): Promise<AgentSearchListing[]> {
  if (!safeId(userId)) return [];
  const specs = await _listSelectableAgentSpecs(userId);
  const { agents: disabledAgentIds } = readDisabledSets(userId);
  return specs.map((agent) => ({
    agent_id: agent.agent_id,
    name: agent.name,
    source: agent.source,
    description_zh: agent.description_zh,
    description_en: agent.description_en,
    interaction_mode: agent.interaction_mode,
    enabled: _effectiveEnabled(agent, disabledAgentIds),
  }));
}

export async function listAgentSearchListings(): Promise<AgentSearchListing[]> {
  return listAgentSearchListingsForUser(getActiveUserId());
}

/**
 * Full declarative Agent specs for dispatch routing, without loading skill
 * catalogs, private memory, or runtime statistics. Runtime code must use this
 * view until the lightweight dispatch policy has admitted a concrete Agent.
 */
export async function listAgentDispatchSpecsForUser(userId: string): Promise<Agent[]> {
  if (!safeId(userId)) return [];
  const specs = await _listSelectableAgentSpecs(userId);
  const { agents: disabledAgentIds } = readDisabledSets(userId);
  return specs.map((agent) => ({
    ...agent,
    enabled: _effectiveEnabled(agent, disabledAgentIds),
  }));
}

function _appVersionForDeps(): string {
  try { return electronApp.getVersion() || ''; } catch { return ''; }
}

export async function listAgentDispatchSpecs(): Promise<Agent[]> {
  return listAgentDispatchSpecsForUser(getActiveUserId());
}

/** proofAgentId is an opt-in single-owner proof read, not a catalog filter
 * for ordinary callers. Selected dependency/enable/source policy stays exact. */
export async function listAgentsForUser(userId: string, proof?: ReadInputProof, proofAgentId?: string): Promise<Agent[]> {
  if (proofAgentId !== undefined && (!proof || !safeId(proofAgentId))) throw new Error('scoped agent proof requires a valid identity');
  if (proof) proof.file(userComponentEnabledFile(userId));
  if (proof && !proofAgentId) {
    for (const dir of [userMarketplaceAgentsDir(userId), userAgentsDir(userId)]) {
      proof.directory(dir);
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir,{withFileTypes:true}).filter(e=>e.isDirectory()&&!e.name.startsWith('.'))) {
        proof.file(path.join(dir,entry.name,'agent.json'));
        proof.file(path.join(dir,entry.name,'_install.json'));
      }
    }
  }
  if (!safeId(userId)) return [];
  const specs = await _listSelectableAgentSpecs(userId, proof, proofAgentId);
  // Overlay per-user enabled overrides outside the cache so toggles take
  // effect immediately without busting the disk-spec cache. Cheap — one
  // small JSON file read per call.
  const { agents: disabledAgentIds, skills: disabledSkillIds } = readDisabledSets(userId);
  const enriched = proof ? specs : await _enrichAgentSpecs(userId, specs);
  const uid = userId;
  const updateFailures = readAgentUpdateFailures(uid);
  // skill_list 里可能是 id，也可能是旧写法的技能名（运行时两种都认）：停用判定按同一规则解析成 id。
  // 只在有停用技能时才取技能清单，常见情况不多一次读盘。
  const refSpecs = disabledSkillIds.size && (!proofAgentId || specs.some(agent=>agent.skill_list?.length))
    ? await _skillSpecsForDisplay(uid,proof) : [];
  const disabledIdOf = (ref: string): string => {
    if (disabledSkillIds.has(ref)) return ref;
    if (!refSpecs.length) return '';
    const [id] = resolveSkillAllowlistRefs(refSpecs, [ref]).ids;
    return id && disabledSkillIds.has(id) ? id : '';
  };
  return enriched.map((agent) => ({
    ...agent,
    enabled: _effectiveEnabled(agent, disabledAgentIds),
    ...(_hubDisabled(agent) ? { hub_disabled: true } : {}),
    // Installed marketplace agents get the full plan (Hub status + local presence). Custom agents
    // reference the user's own skills and are not governed by Hub status, but a skill the user turned
    // off still blocks them (S4 FR-027). Derived fresh each listing so either change shows up at once.
    ...(agent.source === 'marketplace' && agent.skill_list?.length
      ? { dependency_state: readAgentDependencyState(uid, agent.agent_id, agent.skill_list, _appVersionForDeps(), disabledIdOf, proof) }
      : agent.skill_list?.length && disabledSkillIds.size
        ? ((state) => (state.status === 'ready' ? {} : { dependency_state: state }))(
          withUserDisabledDependencies({ status: 'ready', ids: [] }, agent.skill_list, new Set(), disabledIdOf))
        : {}),
    ...(agent.source === 'marketplace'
      ? ((f) => (f ? { update_failure: f } : {}))(activeUpdateFailure(updateFailures, agent.agent_id, agent.version))
      : {}),
  }));
}

/** Agents that passed the current runtime dispatch policy for a queued user. */
export async function listChatDispatchableAgentsForUser(userId: string): Promise<Agent[]> {
  const specs = await listAgentDispatchSpecsForUser(userId);
  const admitted = await Promise.all(
    specs.filter((agent) => agent.enabled !== false).map(async (agent) =>
      getAgentForChatDispatch(userId, agent.agent_id)),
  );
  return admitted.filter((agent): agent is Agent => !!agent);
}

export async function listAgents(): Promise<Agent[]> {
  return listAgentsForUser(getActiveUserId());
}

/** Count AI 团队 agents whose P3394 runtime binds a local CLI. Optional
 *  `excludeAgentId` excludes one agent (the one being deleted). Used to
 *  decide whether a shared gateway process may be stopped. Legacy duplicate
 *  definitions remain valid historical references, so only zero remaining
 *  stored references permits stopping the gateway. New duplicates are refused. */
export async function countP3394GatewayAgentsByCli(
  cli: string | null | undefined,
  options: { excludeAgentId?: string } = {},
): Promise<number> {
  return countP3394GatewayAgentsByCliForUser(getActiveUserId(), cli, options);
}

export async function countP3394GatewayAgentsByCliForUser(
  userId: string,
  cli: string | null | undefined,
  options: { excludeAgentId?: string } = {},
): Promise<number> {
  if (!cli) return 0;
  // Include historical duplicates: hiding one from selection is not removing
  // its stored reference, and must not terminate another conversation's gateway.
  const all = await _listAgentSpecs(userId);
  let count = 0;
  for (const agent of all) {
    if (options.excludeAgentId && agent.agent_id === options.excludeAgentId) continue;
    const rt = agent.runtime as { kind?: string; cli?: string } | undefined;
    if (rt && rt.kind === 'p3394-gateway' && rt.cli === cli) count += 1;
  }
  return count;
}

/**
 * Look up an agent by id. Marketplace/builtin wins on id collision.
 * Returns normalized agent or null.
 */
export async function getAgentForUser(
  userId: string,
  agentId: string | null | undefined,
): Promise<Agent | null> {
  if (!safeId(userId)) return null;
  const norm = await _readAgentSpec(userId, agentId);
  if (!norm) return null;
  return _withAgentRuntimeStats(
    userId,
    _withAgentMemoryEntries(userId, _withDisplaySkillRefs(norm, await _skillSpecsForDisplay(userId))),
  );
}

export async function getAgent(agentId: string | null | undefined): Promise<Agent | null> {
  return getAgentForUser(getActiveUserId(), agentId);
}

/** Read only the persisted runtime-facing spec for an explicit user. */
export async function getAgentRuntimeSpecForUser(
  userId: string,
  agentId: string | null | undefined,
): Promise<Agent | null> {
  if (!safeId(userId)) return null;
  return _readAgentSpec(userId, agentId);
}

async function _readAgentSpec(
  userId: string,
  agentId: string | null | undefined,
  proof?: ReadInputProof,
): Promise<Agent | null> {
  if (!agentId || !safeId(agentId) || agentId === RETIRED_BUILTIN_AGENT_ID) return null;
  for (const source of ['marketplace', 'custom'] as AgentSource[]) {
    const f = isMarketplaceSource(source)
      ? path.join(userMarketplaceAgentDir(userId, agentId), 'agent.json')
      : agentDefinitionFile(userId, agentId);
    proof?.file(f);
    if (!fs.existsSync(f)) continue;
    try {
      const data = await readJson<AgentRaw>(f);
      const norm = normalizeAgent(data, source);
      if (norm) {
        if (isMarketplaceSource(source)) {
          proof?.file(path.join(path.dirname(f),'_install.json'));
          _applyMarketplaceInstallMeta(norm, path.dirname(f));
        }
        proof?.file(userComponentEnabledFile(userId));
        const { agents: disabledAgentIds } = readDisabledSets(userId);
        norm.enabled = _effectiveEnabled(norm, disabledAgentIds);
        return norm;
      }
    } catch { /* ignore */ }
  }
  return null;
}

/**
 * Resolve an ordinary runtime target without touching its private memory or
 * runtime statistics. Once the lightweight policy admits the Agent, normalize
 * legacy workflow skill ids for the model-facing prompt, then recheck policy
 * so a concurrent disable or management-mode transition fails closed.
 */
export async function getAgentForChatDispatch(
  userId: string,
  agentId: string | null | undefined,
  proof?: ReadInputProof,
): Promise<Agent | null> {
  // Refresh before the admission checks and full runtime-spec load. Otherwise
  // an Agent restored on Hub remains locally blocked and never reaches the
  // refresh that would clear its stale disabled state.
  // Custom/local ids return from the helper without network I/O.
  if (agentId) await refreshMarketplaceContentStatus(userId, 'agent', agentId);
  const initialPolicy = await getAgentDispatchPolicy(userId, agentId, proof);
  if (!isAgentChatDispatchable(initialPolicy)) return null;
  const agent = await _readAgentSpec(userId, agentId, proof);
  if (!isAgentChatDispatchable(agent)) return null;
  const runtimeAgent = proof ? agent : _withDisplaySkillRefs(agent, await _skillSpecsForDisplay(userId));
  const currentPolicy = await getAgentDispatchPolicy(userId, agentId, proof);
  return isAgentChatDispatchable(currentPolicy) ? runtimeAgent : null;
}

// ─────────────────────────────────────────────────────────────────────────
// 3. Custom CRUD
// ─────────────────────────────────────────────────────────────────────────

/** spec.json path for the active user's custom agent. Platform agents go
 *  through `_platformAgentSpecFile` directly. */
function customAgentFile(agentId: string): string {
  return agentDefinitionFile(getActiveUserId(), agentId);
}

function customAgentFileForUser(userId: string, agentId: string): string {
  return agentDefinitionFile(userId, agentId);
}

export interface CreateAgentOptions {
  name?: string;
  /** Single-language seed; routed into the current UI language slot. Use
   *  `description_zh` / `description_en` directly only when both languages
   *  are explicitly known. */
  description?: string;
  description_zh?: string;
  description_en?: string;
  workflow?: string;
  icon?: string;
  color?: string;
  interactive?: boolean;
  /** Optional structured display profile. Legacy callers omit this and keep
   *  the old description/workflow-only shape. */
  profile?: AgentProfile;
  knowhow?: string[];
  standards?: string[];
  inputs?: AgentInput[];
  skill_list?: string[];
  /** Picked at create time from the modal's runtime selector. Stored as
   *  authored — `normalizeAgent` validates on read. */
  runtime?: AgentRuntime;
  /** Marketplace category code. Empty string / omitted remains tolerated for legacy/manual specs. */
  category?: string;
  /** Output rendering preference picked in the create-modal dropdown. Validated against
   *  `_OUTPUT_FORMAT_VALUES` before persist — unknown values silently drop the field
   *  (= default auto semantics). The modal sends `'auto'` by default; omitted = field
   *  stays unset on disk and is treated as auto at dispatch time. */
  output_format?: OutputFormat;
  default_model?: { provider: string; model: string };
  creator_binding?: AgentCreatorBinding;
}

/** Route a single `description` input into the current UI language slot.
 *  Explicit `description_zh` / `description_en` always win. Returns the
 *  pair of resolved values (already trimmed; `''` when nothing to set). */
function resolveBilingualDescription(
  legacy: string | undefined,
  zh: string | undefined,
  en: string | undefined,
): { description_zh: string; description_en: string } {
  const l = (legacy || '').trim();
  const z = (zh || '').trim();
  const e = (en || '').trim();
  const lang = descriptionLang(getLanguage());
  return {
    description_zh: z || (l && lang === 'zh' ? l : ''),
    description_en: e || (l && lang !== 'zh' ? l : ''),
  };
}

async function _skillSpecsForDisplay(userId = getActiveUserId(), proof?: ReadInputProof): Promise<SkillAllowlistRef[]> {
  try { return await (proof ? listSkillSpecsForAgentMetadata(userId,{proof}) : listSkillSpecsForAgentMetadata(userId)); }
  catch (err) {
    if (proof) throw err;
    log.warn(`skill display-name map unavailable: ${(err as Error).message}`);
    return [];
  }
}

async function _normalizeWorkflowSkillIds(
  workflow: string,
  userId = getActiveUserId(),
): Promise<string> {
  const text = String(workflow || '');
  if (!text) return text;
  return normalizeKnownSkillRefsForDisplay(text, await _skillSpecsForDisplay(userId));
}

function _withDisplaySkillRefs(agent: Agent, specs: SkillAllowlistRef[]): Agent {
  const workflow = normalizeKnownSkillRefsForDisplay(agent.workflow || '', specs);
  return workflow === agent.workflow ? agent : { ...agent, workflow };
}

function _withAgentMemoryEntries(userId: string, agent: Agent): Agent {
  if (!agent.agent_id) return agent;
  if (isCliAgent(agent)) return agent;
  const res = listAgentEntries(userId, agent.agent_id);
  const fileEntries = res.entries || [];
  if (!fileEntries.length) return agent;
  const existing = agent.profile?.memory || [];
  const seen = new Set(existing.map((entry) => (entry.title || entry.description || '').trim()).filter(Boolean));
  const memory = [...existing];
  for (const text of fileEntries) {
    const trimmed = String(text || '').trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    memory.push({ title: trimmed, source: 'agent_memory' });
  }
  return {
    ...agent,
    profile: {
      ...(agent.profile || {}),
      memory,
    },
  };
}

function _agentMemoryUnsupportedResult(error: string) {
  return { ok: false, error, entries: [], usage: { current: 0, limit: 0, entries_current: 0, entries_limit: 0 } };
}

function _agentMemoryNotSupportedForExternalResult() {
  return _agentMemoryUnsupportedResult('agent memory is not supported for external CLI agents');
}

async function _resolveAgentMemoryTarget(userId: string, agentId: string): Promise<{
  source: AgentSource;
  file: string;
  data: AgentRaw;
} | null> {
  for (const source of ['marketplace', 'custom'] as AgentSource[]) {
    const file = isMarketplaceSource(source)
      ? path.join(userMarketplaceAgentDir(userId, agentId), 'agent.json')
      : customAgentFileForUser(userId, agentId);
    if (!fs.existsSync(file)) continue;
    try {
      const data = await readJson<AgentRaw>(file);
      const norm = normalizeAgent(data, source);
      if (norm?.agent_id === agentId) return { source, file, data };
    } catch {
      /* try the next source */
    }
  }
  return null;
}

function _readAgentRuntimeStats(userId: string, agentId: string): AgentRuntimeStats | undefined {
  if (!safeId(agentId)) return undefined;
  try {
    const raw = JSON.parse(fs.readFileSync(agentRuntimeStatsFile(userId, agentId), 'utf8'));
    return normalizeAgentRuntimeStats(raw);
  } catch {
    return undefined;
  }
}

function _withAgentRuntimeStats(userId: string, agent: Agent): Agent {
  const runtimeStats = _readAgentRuntimeStats(userId, agent.agent_id);
  return runtimeStats ? { ...agent, runtime_stats: runtimeStats } : agent;
}

function bumpAgentSpecRevision(data: AgentRaw): void {
  data._v = (Number(data._v) || 0) + 1;
}

/**
 * Create a custom agent. The call shape keeps historical optional fields, but
 * the quality gate requires a usable name plus at least one description variant
 * before the spec is written.
 */
export async function createCustomAgentForUser(
  userId: string,
  options: CreateAgentOptions = {},
): Promise<Agent | null> {
  const created = await createAgentForUser(userId, options, (name) => {
    assertAgentNameAllowed(name);
    return String(name || '').trim();
  });
  if (isP3394GatewayAgent(created)) await gatewayCatalogChanged?.(userId, true);
  return created;
}

export interface CreatePersonalAssistantOptions {
  name: unknown;
  description?: unknown;
  icon?: unknown;
  color?: unknown;
  instructions?: unknown;
  directory?: unknown;
}

export async function createPersonalAssistantForUser(
  userId: string,
  { name, description, icon, color, instructions, directory }: CreatePersonalAssistantOptions,
  reservedId?: string,
): Promise<Agent | null> {
  if (instructions !== undefined && (typeof instructions !== 'string' || instructions.length > 8000)) {
    throw Object.assign(new Error('invalid personal assistant instructions'), {
      code: 'E_ASSISTANT_INSTRUCTIONS_INVALID',
    });
  }
  let personalDirectory: string | undefined;
  if (directory !== undefined && directory !== '') {
    if (typeof directory !== 'string' || !path.isAbsolute(directory)) throw new Error('Invalid working directory.');
    const { canonicalizePath, isSystemTmpDir } = await import('../util/path-sandbox');
    personalDirectory = canonicalizePath(directory);
    if (!_dirExists(personalDirectory) || isSystemTmpDir(personalDirectory)) throw new Error('Invalid working directory.');
  }
  const agent = await createAgentForUser(userId, {
    name: typeof name === 'string' ? name : '',
    description: typeof description === 'string' ? description : '',
    workflow: typeof instructions === 'string' ? instructions : '',
    category: DEFAULT_MARKETPLACE_CATEGORY_CODE,
    ...(avatars.isKnownIcon(icon) ? { icon } : {}),
    ...(avatars.isKnownColor(color) ? { color } : {}),
  }, normalizePersonalAssistantName, reservedId);
  if (agent && personalDirectory) {
    const config = _readAgentRuntimeConfig(userId);
    config.personal_dirs ??= {};
    config.personal_dirs[agent.agent_id] = personalDirectory;
    _writeAgentRuntimeConfig(userId, config);
  }
  return agent;
}

export function getPersonalAssistantDirectory(userId: string, agentId: string): string | undefined {
  if (!safeId(userId) || !safeId(agentId)) return undefined;
  return _readAgentRuntimeConfig(userId).personal_dirs?.[agentId];
}

async function createAgentForUser(
  userId: string, options: CreateAgentOptions, normalizeName: (name: string) => string, reservedId?: string,
): Promise<Agent | null> {
  if (!safeId(userId)) throw new Error('invalid user id');
  return fileEditLock(userAgentsDir(userId)).runExclusive(() =>
    createAgentUnderCatalogLock(userId, options, normalizeName, reservedId));
}

async function createAgentUnderCatalogLock(
  userId: string,
  { name = '', description = '', description_zh, description_en, workflow = '', icon, color, interactive, profile, knowhow, standards, inputs, skill_list, runtime, category, output_format, default_model, creator_binding }: CreateAgentOptions,
  normalizeName: (name: string) => string,
  reservedId?: string,
): Promise<Agent | null> {
  if (!safeId(userId)) throw new Error('invalid user id');
  const displayName = normalizeName(name);
  await assertExternalCliUniqueForUser(userId, runtime);
  await assertAgentNameUniqueForUser(userId, displayName);
  fs.mkdirSync(userAgentsDir(userId), { recursive: true });
  const occupied = (id: string) => fs.existsSync(path.join(userMarketplaceAgentDir(userId, id), 'agent.json'))
    || fs.existsSync(customAgentFileForUser(userId, id));
  if (reservedId !== undefined && (!isValidAgentId(reservedId) || occupied(reservedId))) {
    throw new Error('reserved assistant id is unavailable');
  }
  let agentId = reservedId ?? genAgentId();
  while (occupied(agentId)) agentId = genAgentId();
  // mkdir <aid>/ first so writeJson on agent.json has a parent.
  fs.mkdirSync(agentDir(userId, agentId), { recursive: true });
  const desc = resolveBilingualDescription(description, description_zh, description_en);
  const normalizedWorkflow = await _normalizeWorkflowSkillIds(String(workflow || ''), userId);
  const creatorBinding = creator_binding === undefined ? null : normalizeAgentCreatorBinding(creator_binding);
  if (creator_binding !== undefined && !creatorBinding) throw new Error('creator_agent_provenance_invalid');
  const data: AgentRaw = {
    agent_id: agentId,
    name: displayName || t('agent.default_name'),
    description_zh: desc.description_zh,
    description_en: desc.description_en,
    workflow: normalizedWorkflow,
    created_at: nowIso(),
    updated_at: nowIso(),
    _v: 1,
    status: 'approved',
    ...(creatorBinding ? { creator_binding: creatorBinding } : {}),
  };
  // Only emit `category` to disk when supplied; empty string is omitted so existing agents
  // don't get spurious "category: ''" lines through resave. Candidate membership is dynamic,
  // so this layer only normalizes the code shape.
  const cleanCategory = typeof category === 'string' && category.trim()
    ? normalizeMarketplaceCategoryCode(category)
    : '';
  if (cleanCategory) data.category = cleanCategory;
  if (avatars.isKnownIcon(icon)) data.icon = icon;
  if (avatars.isKnownColor(color)) data.color = color;
  if (typeof interactive === 'boolean') data.interactive = interactive;
  const cleanProfile = normalizeAgentProfile({ profile, knowhow, standards });
  if (Array.isArray(inputs)) data.inputs = validateAgentInputs(inputs);
  if (Array.isArray(skill_list)) {
    const rawSkills = skill_list.filter((value): value is string => typeof value === 'string' && safeId(value));
    const specs = await listSkillSpecsForAgentMetadata(userId);
    data.skill_list = resolveSkillAllowlistRefs(specs, rawSkills).ids;
  }
  if (cleanProfile?.knowhow) data.knowhow = cleanProfile.knowhow;
  if (cleanProfile?.standards) data.standards = cleanProfile.standards;
  // Persist `output_format` only when the caller supplied a non-auto value the
  // enum recognizes. Auto is the implicit default, so leaving it off keeps
  // agent specs clean while dispatch still injects automatic layout rules.
  const cleanOutputFormat = _canonicalOutputFormat(output_format);
  if (cleanOutputFormat && cleanOutputFormat !== 'auto') {
    data.output_format = cleanOutputFormat;
  }
  if (default_model !== undefined && default_model !== null) {
    const cleanDefaultModel = _normalizeAgentDefaultModel(default_model);
    if (!cleanDefaultModel) throw new Error('agent_default_model_invalid');
    data.default_model = cleanDefaultModel;
  }
  // Persist runtime only when it survives validation; an in_process
  // selection is the implicit default and not written to disk so old
  // tooling diffs cleanly.
  const rt = _normalizeRuntime(runtime);
  if (rt && (rt.kind === 'cli' || rt.kind === 'p3394-gateway')) {
    data.runtime = rt;
    // Coding CLIs (claude / codex) need a working directory. We inject
    // a `project_dir` input dependency so the standard agent-input-form
    // pipeline collects it before the first dispatch — same UX as any
    // other required input. The agent worker reads the submitted
    // value to set CLI cwd.
    if (cliIsCodingAgent(rt.cli)) {
      data.inputs = [_buildProjectDirInput()];
    }
  }
  data.interface_contract = deriveAgentInterfaceContract(
    _normalizeRuntime(data.runtime),
    _canonicalOutputFormat(data.output_format),
  );
  // Quality validation gate. EXTREME findings (missing required fields / red
  // flags in workflow text / etc.) block the write; MEDIUM warnings pass
  // through but are persisted for UI surfacing. Persist runs in both branches
  // so the latest report on disk always matches the most recent intent.
  const report = validateAgentSpec({ agentJson: data });
  void persistQualityReport({
    uid: userId, kind: 'agent', id: agentId, report,
  });
  if (!report.ok) {
    // Roll back the freshly-mkdir'd directory so a rejected create doesn't
    // leave behind an empty <aid>/ that would later confuse `listAgents`.
    try { fs.rmSync(agentDir(userId, agentId), { recursive: true, force: true }); }
    catch { /* tolerate cleanup failure */ }
    throw new Error(_validationErrorMessage(report));
  }

  const portrait = avatars.assistantAvatarIcon(data.icon, agentId, _normalizeRuntime(data.runtime));
  if (portrait) data.icon = portrait;
  await writeJson(customAgentFileForUser(userId, agentId), data);
  _invalidateAgentListCacheForUser(userId);
  log.info(`created id=${agentId} name=${data.name}`);
  return normalizeAgent(data, 'custom');
}

export async function createCustomAgent(options: CreateAgentOptions = {}): Promise<Agent | null> {
  return createCustomAgentForUser(getActiveUserId(), options);
}

/** Build a single-line error message from a failed report. Used to surface
 *  validation rejection up the create/update path's existing throw flow. */
function _validationErrorMessage(report: QualityReport): string {
  const top = report.violations.find((v) => v.level === 'EXTREME');
  if (!top) return 'validation failed';
  return `validation failed (${top.rule}): ${top.suggested_fix}`;
}

/** Required-input schema injected on every external coding agent. The
 *  field id `project_dir` is a contract — the dispatch path looks for
 *  exactly this id when extracting the cwd from a form submission.
 *  Built at injection time so the persisted `label` follows the user's
 *  current UI language (single-language per agent.json — bilingual lives
 *  only in the locale table, not in the persisted schema). */
export const PROJECT_DIR_INPUT_ID = 'project_dir';
function _buildProjectDirInput(): AgentInput {
  return {
    id: PROJECT_DIR_INPUT_ID,
    type: 'directory',
    label: t('agent.cli.project_dir.label'),
    required: true,
    default: '',
  };
}

export interface UpdateAgentFields {
  name?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  workflow?: string;
  /** Display avatar tokens. Pass a string to set; omitted = untouched. */
  icon?: string;
  color?: string;
  /** Three-way update:
   *   array → replace (filtered through `safeId`)
   *   null  → drop the dependency metadata
   *   omitted → untouched */
  skill_list?: string[] | null;
  /** Three-way update mirror of `skill_list`:
   *   array → replace (validated via `validateAgentInputs`)
   *   null  → drop the field
   *   omitted → untouched */
  inputs?: AgentInput[] | null;
  /** Three-way update:
   *   boolean → set the flag
   *   null  → drop the field (revert to "missing" = false at read time)
   *   omitted → untouched */
  interactive?: boolean | null;
  /** Legacy compatibility input:
   *   object → extract knowhow / standards into top-level fields
   *   null   → drop legacy profile plus top-level knowhow / standards
   *   omitted → untouched */
  profile?: AgentProfile | null;
  /** Three-way update for display capabilities. Stored as top-level agent.json
   *  fields; `profile` is only a legacy compatibility input. */
  knowhow?: string[] | null;
  standards?: string[] | null;
  /** Three-way update:
   *   AgentRuntime → replace (validated; in_process collapses to "drop")
   *   null         → drop runtime (revert to in_process default)
   *   omitted      → untouched
   *  Authored by the create modal + edit UI, not the LLM edit prompt. */
  runtime?: AgentRuntime | null;
  /** Marketplace category code. Empty string drops the field; omitted = untouched.
   *  Authored by hidden create defaults or by the agent-edit LLM via the `<category>` sub-tag.
   *  Missing model output is repaired to the default category on create. */
  category?: string;
  /** Three-way update:
   *   array (possibly empty) → replace (filtered to non-empty strings)
   *   null  → drop the field
   *   omitted → untouched
   *  UI/compatibility metadata authored by the agent edit UI, NOT the
   *  agent-edit LLM. */
  enabled_connectors?: string[] | null;
  /** Three-way update:
   *   OutputFormat string → set (one of the constrained enum values)
   *   null                 → drop (revert to default 'auto')
   *   omitted              → untouched
   *  Authored by the agent edit UI dropdown. */
  output_format?: OutputFormat | null;
  /** Three-way update for the per-agent default execution model (in-process
   *  agents only):
   *   object → set (validated; blank parts reject the whole update)
   *   null   → drop (revert to following the global default entry)
   *   omitted → untouched
   *  Authored by the agent edit UI. */
  default_model?: { provider: string; model: string } | null;
  /** Three-way update for the per-agent default thinking strength:
   *   level → set ('off' | 'low' | 'high')
   *   null  → drop (revert to following the global preference)
   *   omitted → untouched
   *  Authored by the agent edit UI. */
  default_thinking?: 'off' | 'low' | 'high' | null;
}

/**
 * Update any mutable field on a custom agent. Builtin agents are
 * read-only — returns null if the target is builtin or missing.
 */
export async function updateCustomAgentForUser(
  userId: string, agentId: string, updates: UpdateAgentFields,
  expected?: Pick<Agent, 'skill_list' | 'enabled_connectors'>,
): Promise<Agent | null> {
  if (!safeId(userId) || !safeId(agentId)) return null;
  // Lifecycle first, then the existing agent-directory single-step lock.
  const updated = await withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentsDir(userId)).runExclusive(() =>
      updateCustomAgentUnderCatalogLock(userId, agentId, updates, expected)));
  if (updated && Object.hasOwn(updates, 'runtime')) await gatewayCatalogChanged?.(userId);
  return updated;
}

async function updateCustomAgentUnderCatalogLock(
  userId: string,
  agentId: string,
  updates: UpdateAgentFields,
  expected?: Pick<Agent, 'skill_list' | 'enabled_connectors'>,
): Promise<Agent | null> {
  if (!safeId(userId) || !agentId || !safeId(agentId)) return null;
  const f = customAgentFileForUser(userId, agentId);
  if (!fs.existsSync(f)) return null;
  const data = await readJson<AgentRaw>(f);
  if (expected) {
    for (const key of ['skill_list', 'enabled_connectors'] as const) {
      if (Object.hasOwn(updates, key) && JSON.stringify(data[key] ?? null) !== JSON.stringify(expected[key] ?? null)) {
        throw new Error('Assistant capabilities changed. Refresh and try again.');
      }
    }
  }
  const oldRuntime = _normalizeRuntime(data.runtime);
  const oldName = typeof (data as any).name === 'string' ? (data as any).name : '';
  // A full save can echo the stored display name, including names that
  // were accepted by the personal assistant creator.
  if (oldName && updates?.name === oldName) {
    updates = { ...updates };
    delete updates.name;
  }
  await _applyAgentUpdates(data, agentId, updates, userId);
  if (expected && Array.isArray(updates.skill_list) && updates.skill_list.some(id => !Array.isArray(data.skill_list) || !data.skill_list.includes(id))) {
    throw new Error('Skill no longer available. Refresh and try again.');
  }
  const nextRuntime = _normalizeRuntime(data.runtime);
  if (nextRuntime?.kind === 'p3394-gateway'
      && (oldRuntime?.kind !== 'p3394-gateway' || oldRuntime.cli !== nextRuntime.cli)) {
    await assertExternalCliUniqueForUser(userId, nextRuntime, agentId);
  }

  // Quality gate (same policy as createCustomAgent): EXTREME blocks the
  // write so the on-disk spec doesn't regress; MEDIUM persists but writes
  // through.
  const report = validateAgentSpec({ agentJson: data });
  void persistQualityReport({
    uid: userId, kind: 'agent', id: agentId, report,
  });
  if (!report.ok) {
    throw new Error(_validationErrorMessage(report));
  }

  await writeJson(f, data);
  _invalidateAgentListCacheForUser(userId);
  log.info(`updated id=${agentId}`);
  // Propagate a name change into every conversation roster that already
  // lists this agent. members.json snapshots the name at join time and the
  // @-router resolves on roster-first, so without this sweep `@<old-name>`
  // would keep matching in old chats.
  const newName = typeof (data as any).name === 'string' ? (data as any).name : '';
  if (newName && newName !== oldName) {
    try { await renameAgentInMembers(userId, agentId, newName); }
    catch (err) { log.warn(`rename roster sweep failed id=${agentId}: ${(err as Error).message}`); }
  }
  return normalizeAgent(data, 'custom');
}

export async function updateCustomAgent(
  agentId: string, updates: UpdateAgentFields,
): Promise<Agent | null> {
  return updateCustomAgentForUser(getActiveUserId(), agentId, updates);
}

/** Pure mutator: apply `updates` onto a raw agent spec object. Shared by
 *  `updateCustomAgent` and the dev-mode built-in update path so the field
 *  semantics stay identical regardless of source. Throws on reserved-name
 *  collision (matches existing custom behavior). */
function _stripEmbeddedProfileKeys(data: AgentRaw, keys: string[]): void {
  const embedded = _plainObj(data.profile);
  if (!embedded) return;
  let changed = false;
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(embedded, key)) {
      delete embedded[key];
      changed = true;
    }
  }
  if (!changed) return;
  if (Object.keys(embedded).length) data.profile = embedded;
  else delete data.profile;
}

function _setAgentTextListField(
  data: AgentRaw,
  key: 'knowhow' | 'standards',
  value: string[] | null | undefined,
): void {
  _stripEmbeddedProfileKeys(data, [key]);
  if (value === null) {
    delete (data as Record<string, unknown>)[key];
    return;
  }
  if (Array.isArray(value)) {
    const clean = _profileTextList(value, 16);
    if (clean) (data as Record<string, unknown>)[key] = clean;
    else delete (data as Record<string, unknown>)[key];
  }
}

function _applyLegacyProfileUpdate(data: AgentRaw, value: AgentProfile | null | undefined): void {
  _stripEmbeddedProfileKeys(data, ['knowhow', 'standards', 'workflow', 'flow', 'workflow_steps', 'memory']);
  if (value === null) {
    delete data.profile;
    delete (data as Record<string, unknown>).knowhow;
    delete (data as Record<string, unknown>).standards;
    return;
  }
  const cleanProfile = normalizeAgentProfile({ profile: value });
  if (cleanProfile?.knowhow) data.knowhow = cleanProfile.knowhow;
  else delete data.knowhow;
  if (cleanProfile?.standards) data.standards = cleanProfile.standards;
  else delete data.standards;
}

async function _applyAgentUpdates(
  data: AgentRaw,
  agentId: string,
  updates: UpdateAgentFields,
  userId = getActiveUserId(),
): Promise<void> {
  const hasSkillUpdate = Object.prototype.hasOwnProperty.call(updates || {}, 'skill_list');
  const hasModelUpdate = Object.prototype.hasOwnProperty.call(updates || {}, 'default_model');
  let creatorPolicy: CreatorAgentBindingPolicy | null = null;
  if (hasSkillUpdate || hasModelUpdate) {
    if (Object.prototype.hasOwnProperty.call(data, 'creator_binding')) {
      const provenance = normalizeAgentCreatorBinding(data.creator_binding);
      if (!provenance) throw new Error('creator_agent_binding_invalid');
      let binding;
      try { binding = await readCreatorAgentBinding(userId, provenance.presetId, provenance.version); }
      catch { throw new Error('creator_agent_binding_invalid'); }
      if (!binding || binding.agentId !== agentId || binding.manifestDigest !== provenance.manifestDigest
          || binding.materializationRevision !== provenance.materializationRevision) {
        throw new Error('creator_agent_binding_required');
      }
      creatorPolicy = binding.policy;
      let manifest;
      try { manifest = await readCreatorPresetVersion(userId, provenance.presetId, provenance.version); }
      catch { throw new Error('creator_agent_binding_required'); }
      if (!manifest || creatorManifestDigest(manifest) !== provenance.manifestDigest
          || !creatorBindingPolicyMatchesManifest(creatorPolicy, manifest)) {
        throw new Error('creator_agent_binding_required');
      }
      const currentSkills = Array.isArray(data.skill_list)
        ? data.skill_list.filter((value): value is string => typeof value === 'string' && safeId(value))
        : [];
      if (currentSkills.some((skill) => !creatorPolicy!.skillIds.includes(skill))) {
        throw new Error('creator_agent_skill_scope_invalid');
      }
      const currentModel = _normalizeAgentDefaultModel(data.default_model);
      if (!currentModel
          || currentModel.provider !== creatorPolicy.model.providerId
          || currentModel.model !== creatorPolicy.model.modelId) {
        throw new Error('creator_agent_model_policy_invalid');
      }
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'name')) {
    const incomingName = typeof updates.name === 'string' ? updates.name : '';
    // A native personal assistant was created under the display-name rule
    // (spaces, broader scripts). Editing it must use the same rule; every
    // other identifier keeps the historical @-token contract.
    const currentRuntime = _normalizeRuntime((data as any).runtime);
    const personalAssistant = (data as any).agent_id !== 'commander'
      && (data as any).interaction_mode !== 'management_only'
      && (data as any).source !== 'marketplace'
      && (!currentRuntime || currentRuntime.kind === 'in_process');
    if (personalAssistant) {
      const normalized = normalizePersonalAssistantName(incomingName);
      (updates as any).name = normalized;
      await assertAgentNameUniqueForUser(userId, normalized, agentId);
    } else {
      assertAgentNameAllowed(incomingName);
      const trimmed = incomingName.trim();
      if (trimmed) await assertAgentNameUniqueForUser(userId, trimmed, agentId);
    }
  }
  // CLI-backed agents have no authored workflow / skill_list — the
  // edit prompt forbids the LLM from emitting those tags, but if it
  // slips up we silently drop the field so the spec stays clean.
  // Compute on the post-update runtime: a runtime change in the same
  // turn (in_process → cli) takes effect first, then the strip runs.
  const incomingRuntime = Object.prototype.hasOwnProperty.call(updates || {}, 'runtime')
    ? _normalizeRuntime((updates as any).runtime)
    : null;
  const effectiveCli = incomingRuntime
    ? incomingRuntime.kind === 'p3394-gateway'
    : (_normalizeRuntime((data as any).runtime)?.kind === 'p3394-gateway');
  if (effectiveCli) {
    if ('workflow' in (updates || {})) delete (updates as any).workflow;
    if ('skill_list' in (updates || {})) delete (updates as any).skill_list;
    if ('profile' in (updates || {})) delete (updates as any).profile;
    if ('knowhow' in (updates || {})) delete (updates as any).knowhow;
    if ('standards' in (updates || {})) delete (updates as any).standards;
  }
  for (const k of ['name', 'workflow'] as const) {
    if (Object.prototype.hasOwnProperty.call(updates || {}, k)) {
      const v = (updates as any)[k];
      const next = typeof v === 'string' ? v : '';
      (data as any)[k] = k === 'workflow' ? await _normalizeWorkflowSkillIds(next, userId) : next;
    }
  }
  // First migrate any persisted legacy `description` into the bilingual pair
  // (lossless, content-based for historical data). Then apply incoming
  // updates: explicit `description_zh` / `description_en` write through;
  // single `description` routes to the current UI language slot unless that
  // slot was explicitly set this turn.
  // Strip legacy `description` from the JSON at the end so it can't shadow
  // explicit values on the next read.
  {
    const persisted = typeof (data as any).description === 'string' ? (data as any).description.trim() : '';
    if (persisted) {
      const isChinese = /[一-鿿]/.test(persisted);
      if (isChinese && !(data as any).description_zh) (data as any).description_zh = persisted;
      else if (!isChinese && !(data as any).description_en) (data as any).description_en = persisted;
    }
  }
  const hasZh = Object.prototype.hasOwnProperty.call(updates || {}, 'description_zh');
  const hasEn = Object.prototype.hasOwnProperty.call(updates || {}, 'description_en');
  const hasLegacy = Object.prototype.hasOwnProperty.call(updates || {}, 'description');
  if (hasZh) {
    const v = (updates as any).description_zh;
    data.description_zh = typeof v === 'string' ? v : '';
  }
  if (hasEn) {
    const v = (updates as any).description_en;
    data.description_en = typeof v === 'string' ? v : '';
  }
  if (hasLegacy) {
    const v = (updates as any).description;
    // Non-string legacy update is a no-op: with two distinct language slots
    // there is no sane "clear description" interpretation. Use explicit
    // `description_zh` / `description_en` updates to clear individual sides.
    if (typeof v === 'string') {
      const legacy = v.trim();
      if (legacy) {
        const lang = descriptionLang(getLanguage());
        if (lang === 'zh' && !hasZh) data.description_zh = legacy;
        if (lang !== 'zh' && !hasEn) data.description_en = legacy;
      }
    }
  }
  delete (data as any).description;
  await applyAgentSettings(userId, { updates, creatorPolicy, data, agentId });
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'default_thinking')) {
    const v = updates.default_thinking;
    if (v === 'off' || v === 'low' || v === 'high') {
      (data as { default_thinking?: 'off' | 'low' | 'high' }).default_thinking = v;
    } else {
      delete (data as { default_thinking?: unknown }).default_thinking;
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'icon')) {
    const v = (updates as any).icon;
    if (avatars.isKnownIcon(v)) data.icon = v;
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'color')) {
    const v = (updates as any).color;
    if (avatars.isKnownColor(v)) data.color = v;
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'interactive')) {
    const v = updates.interactive;
    if (v === null) {
      delete data.interactive;
    } else if (typeof v === 'boolean') {
      data.interactive = v;
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'profile')) {
    _applyLegacyProfileUpdate(data, updates.profile);
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'knowhow')) {
    _setAgentTextListField(data, 'knowhow', updates.knowhow);
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'standards')) {
    _setAgentTextListField(data, 'standards', updates.standards);
  }
  // category: explicit empty-string drops the field; any non-empty string is normalized to a
  // safe code shape. Candidate membership is prompt-time dynamic, not a static backend list.
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'category')) {
    const v = (updates as any).category;
    const trimmed = typeof v === 'string' ? v.trim() : '';
    if (!trimmed) delete (data as any).category;
    else (data as any).category = normalizeMarketplaceCategoryCode(trimmed);
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'runtime')) {
    const v = updates.runtime;
    // The runtime *kind* is locked at create time. Once an agent is
    // CLI-backed, post-create updates may only swap which CLI backs
    // it (cli → cli with a different `cli` field); reverting to
    // in-process would orphan the description / inputs that were
    // authored for a CLI runtime. The renderer enforces this in the
    // detail-page selector; we mirror it here so the rule survives
    // any other update path (tests, future scripts, IPC misuse).
    const existingKind: 'cli' | 'in_process' = data.runtime &&
      _normalizeRuntime(data.runtime)?.kind === 'p3394-gateway' ? 'cli' : 'in_process';
    const incomingKind: 'cli' | 'in_process' | null = v === null
      ? 'in_process'
      : (_normalizeRuntime(v)?.kind === 'p3394-gateway' ? 'cli' : 'in_process');
    if (incomingKind !== null && incomingKind !== existingKind) {
      log.warn(`agent ${agentId}: ignored runtime kind switch ${existingKind} → ${incomingKind}`);
    } else if (v === null) {
      delete data.runtime;
    } else {
      const rt = _normalizeRuntime(v);
      if (!rt || rt.kind === 'in_process') delete data.runtime;
      else data.runtime = rt;
    }
    // Reconcile the project_dir input with the (post-update) cli kind.
    // Coding cli ↔ project_dir input is a contract, not a user-authored
    // schema: swap claude → codex keeps it, swap to a non-coding cli
    // drops it, etc. We don't touch any other input the user defined.
    const finalCli = data.runtime && _normalizeRuntime(data.runtime)?.kind === 'cli'
      ? (_normalizeRuntime(data.runtime) as Extract<AgentRuntime, { kind: 'cli' }>).cli
      : '';
    const wantsProjectDir = cliIsCodingAgent(finalCli);
    const inputs = Array.isArray(data.inputs) ? validateAgentInputs(data.inputs) : [];
    const without = inputs.filter((i) => i.id !== PROJECT_DIR_INPUT_ID);
    if (wantsProjectDir) data.inputs = [_buildProjectDirInput(), ...without];
    else if (without.length) data.inputs = without;
    else delete data.inputs;
  }
  data.interface_contract = deriveAgentInterfaceContract(
    _normalizeRuntime(data.runtime),
    _canonicalOutputFormat(data.output_format),
  );
  if (!data.name) data.name = t('agent.default_name');
  bumpAgentSpecRevision(data);
  data.updated_at = nowIso();
}

async function applyAgentSettings(userId: string, { updates, creatorPolicy, data, agentId }: {
  updates: UpdateAgentFields;
  creatorPolicy: CreatorAgentBindingPolicy;
  data: AgentRaw;
  agentId: string;
}) {
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'skill_list')) {
    const v = updates.skill_list;
    if (v === null) {
      if (creatorPolicy) data.skill_list = [];
      else delete data.skill_list;
    } else if (Array.isArray(v)) {
      const raw = v.filter((x) => typeof x === 'string' && safeId(x));
      // 按**名字**写的引用也要能解析：模型看到的技能名可能是中文（如 `AI产品构建评测`），`safeId` 只认 ASCII，
      // 先按它过滤会让这类名字在解析前就被静默丢掉。解析结果落地的一定是安全的 id。
      // 受管创建器是封闭清单，只能写清单里的 id，所以它仍然只用 `raw`（行为不变）。
      const namedRefs = v.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !x.startsWith('builtin:'));
      // Open built-in capabilities are not in the skill registry (so the resolver below would drop
      // them as unknown); keep the ones the client actually offers, once each.
      const builtinKept = [...new Set(v.filter((x): x is string => typeof x === 'string' && isKnownBuiltinRef(x)))];
      const builtinDropped = v.filter((x) => typeof x === 'string' && x.startsWith('builtin:') && !isKnownBuiltinRef(x));
      if (creatorPolicy && raw.some((skill) => !creatorPolicy.skillIds.includes(skill))) {
        throw new Error('creator_agent_skill_scope_invalid');
      }
      // 受管创建器的技能范围是封闭清单：内置能力同样不得超出，否则它能绕过范围拿到系统技能
      if (creatorPolicy && builtinKept.some((ref) => !creatorPolicy.skillIds.includes(ref))) {
        throw new Error('creator_agent_skill_scope_invalid');
      }
      // Scope metadata to this agent while preserving enabled external-package
      // refs, so another agent's private (`ownerAgent`) skill resolves as
      // unknown and gets dropped.
      const specs = await listSkillSpecsForAgentMetadata(userId, { forAgentId: agentId });
      const { ids, unknown } = resolveSkillAllowlistRefs(specs, creatorPolicy ? raw : namedRefs);
      if (unknown.length) {
        log.warn(`agent ${agentId}: unknown skills dropped: ${unknown.join(',')}`);
      }
      if (builtinDropped.length) {
        log.warn(`agent ${agentId}: unknown built-in capabilities dropped: ${builtinDropped.join(',')}`);
      }
      data.skill_list = [...ids, ...builtinKept];
    }
    // any other value (undefined sneaking through) is a no-op
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'inputs')) {
    const v = updates.inputs;
    if (v === null) {
      delete data.inputs;
    } else if (Array.isArray(v)) {
      // Re-validate on every write so even a trusted caller can't slip a
      // half-formed schema past us.
      data.inputs = validateAgentInputs(v);
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'enabled_connectors')) {
    const v = (updates as { enabled_connectors?: string[] | null }).enabled_connectors;
    if (v === null) {
      delete (data as { enabled_connectors?: unknown }).enabled_connectors;
    } else if (Array.isArray(v)) {
      const ids = v
        .filter((s): s is string => typeof s === 'string')
        .map((s) => s.trim())
        .filter((s) => s.length > 0 && safeId(s));
      (data as { enabled_connectors?: string[] }).enabled_connectors = ids;
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'output_format')) {
    const v = (updates as { output_format?: OutputFormat | null }).output_format;
    const clean = _canonicalOutputFormat(v);
    if (v === null || clean === 'auto') {
      // 'auto' is the implicit default; don't write it to disk so spec
      // diffs stay clean and unset agents don't suddenly get a field.
      delete (data as { output_format?: unknown }).output_format;
    } else if (clean) {
      (data as { output_format?: OutputFormat }).output_format = clean;
    }
  }
  if (Object.prototype.hasOwnProperty.call(updates || {}, 'default_model')) {
    const v = updates.default_model;
    const clean = _normalizeAgentDefaultModel(v);
    if (creatorPolicy && (!clean || clean.provider !== creatorPolicy.model.providerId
      || clean.model !== creatorPolicy.model.modelId)) {
      throw new Error('creator_agent_model_policy_invalid');
    }
    if (v === null || clean === null) {
      // null (or an unusable shape) drops the field → follow the global
      // default entry. Blank/partial payloads must not poison turn
      // resolution, so they collapse the same way.
      delete (data as { default_model?: unknown }).default_model;
    } else {
      (data as { default_model?: { provider: string; model: string } }).default_model = clean;
    }
  }
}

/** Edit-chat dispatcher: routes to custom write for custom agents, and to
 *  the dev-only built-in dual-write (src + data) for built-in agents in
 *  dev mode. Returns null if the id resolves to neither, or if a built-in
 *  write is attempted outside dev mode. */
export async function updateAgentSpec(
  agentId: string, updates: UpdateAgentFields,
): Promise<Agent | null> {
  return updateAgentSpecForUser(getActiveUserId(), agentId, updates);
}

export async function updateAgentSpecForUser(
  userId: string,
  agentId: string,
  updates: UpdateAgentFields,
): Promise<Agent | null> {
  if (!safeId(userId)) return null;
  if (!agentId) return null;
  if (fs.existsSync(customAgentFileForUser(userId, agentId))) {
    return updateCustomAgentForUser(userId, agentId, updates);
  }
  if (fs.existsSync(userMarketplaceAgentDir(userId, agentId))) {
    return null;
  }
  return null;
}

/** True iff `agentId` resolves to a built-in spec (the runtime data tree).
 *  Mirrors `isBuiltinSkill`. */
export function isBuiltinAgent(agentId: string): boolean {
  if (!agentId) return false;
  return fs.existsSync(_platformAgentSpecFile(agentId));
}

/** Internal: shared apply + cache invalidation for the dev module. */
export async function _applyAgentUpdatesAndInvalidate(
  data: AgentRaw, agentId: string, updates: UpdateAgentFields,
): Promise<Agent | null> {
  await _applyAgentUpdates(data, agentId, updates);
  _invalidateAgentListCache();
  return normalizeAgent(data, 'marketplace');
}

/**
 * Append a learned System B skill without System A's unknown-id filter.
 * Only a valid absent skill_list or an already-listed skill is a no-op.
 * Missing/unreadable/corrupt metadata and invalid creator provenance must
 * reject so the caller reports the saved skill as partial success.
 * assertCurrent is the host's original captured account fence, not a lifecycle
 * bypass. It is repeated under both locks and by storage at atomic commit.
 */
export async function appendAgentSkill(
  userId: string, agentId: string, skillId: string, assertCurrent?: () => void,
): Promise<boolean> {
  if (!safeId(userId) || !agentId || !safeId(agentId) || !safeId(skillId)) return false;
  assertCurrent?.();
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentsDir(userId)).runExclusive(() =>
      appendAgentSkillUnderCatalogLock(userId, agentId, skillId, assertCurrent)));
}

function agentSkillMetadataFailure(reason: string): Error {
  return Object.assign(new Error(`agent skill metadata update failed: ${reason}`), {
    code: 'E_AGENT_SKILL_METADATA_UPDATE_FAILED',
  });
}

async function appendAgentSkillUnderCatalogLock(
  userId: string, agentId: string, skillId: string, assertCurrent?: () => void,
): Promise<boolean> {
  assertCurrent?.();
  const f = customAgentFileForUser(userId, agentId);
  let data: AgentRaw;
  try { data = JSON.parse(await fsp.readFile(f, 'utf8')); }
  catch (error) {
    throw agentSkillMetadataFailure((error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'agent missing' : error instanceof SyntaxError ? 'agent metadata corrupt' : 'agent metadata unreadable');
  }
  assertCurrent?.();
  if (!data || typeof data !== 'object' || Array.isArray(data) || data.agent_id !== agentId) {
    throw agentSkillMetadataFailure('agent metadata identity invalid');
  }
  let skillList: string[] | undefined;
  if (data.skill_list !== undefined) {
    if (!Array.isArray(data.skill_list)
        || data.skill_list.some(value => typeof value !== 'string' || (!safeId(value) && parseBuiltinRef(value) === null))) {
      throw agentSkillMetadataFailure('explicit skill_list invalid');
    }
    skillList = data.skill_list;
  }
  if (Object.prototype.hasOwnProperty.call(data, 'creator_binding')) {
    const provenance = normalizeAgentCreatorBinding(data.creator_binding);
    if (!provenance) throw agentSkillMetadataFailure('creator_agent_binding_invalid');
    let binding: StoredCreatorAgentBinding | null;
    try { binding = await readCreatorAgentBinding(userId, provenance.presetId, provenance.version); }
    catch { throw agentSkillMetadataFailure('creator_agent_binding_invalid'); }
    if (!binding || binding.agentId !== agentId || binding.manifestDigest !== provenance.manifestDigest
        || binding.materializationRevision !== provenance.materializationRevision
        || !binding.policy.skillIds.includes(skillId)) throw agentSkillMetadataFailure('creator_agent_binding_required');
    let manifest;
    try { manifest = await readCreatorPresetVersion(userId, provenance.presetId, provenance.version); }
    catch { throw agentSkillMetadataFailure('creator_agent_binding_required'); }
    if (!manifest || creatorManifestDigest(manifest) !== provenance.manifestDigest
        || !creatorBindingPolicyMatchesManifest(binding.policy, manifest)) {
      throw agentSkillMetadataFailure('creator_agent_binding_required');
    }
  }
  assertCurrent?.();
  if (skillList === undefined || skillList.includes(skillId)) return false;
  data.skill_list = [...skillList, skillId];
  bumpAgentSpecRevision(data);
  data.updated_at = nowIso();
  await writeJson(f, data, assertCurrent ? () => { assertCurrent(); return true; } : undefined);
  _invalidateAgentListCacheForUser(userId);
  log.info(`appended skill "${skillId}" to agent ${agentId}.skill_list`);
  return true;
}

export async function addCustomAgentMemory(agentId: string, content: string) {
  const userId = getActiveUserId();
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentsDir(userId)).runExclusive(() => addCustomAgentMemoryAdmitted(userId, agentId, content)));
}

async function addCustomAgentMemoryAdmitted(userId: string, agentId: string, content: string) {
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  const target = await _resolveAgentMemoryTarget(userId, agentId);
  if (!target) return { ok: false, error: 'agent not found or read-only', entries: [], usage: { current: 0, limit: 0 } };
  if (_normalizeRuntime(target.data.runtime)?.kind === 'p3394-gateway') return _agentMemoryNotSupportedForExternalResult();
  const res = addAgentEntry(userId, agentId, content);
  if (res.ok) _invalidateAgentListCacheForUser(userId);
  return res;
}

export async function removeCustomAgentMemory(agentId: string, oldText: string) {
  const userId = getActiveUserId();
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentsDir(userId)).runExclusive(() => removeCustomAgentMemoryAdmitted(userId, agentId, oldText)));
}

async function removeCustomAgentMemoryAdmitted(userId: string, agentId: string, oldText: string) {
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  const target = await _resolveAgentMemoryTarget(userId, agentId);
  if (!target) return { ok: false, error: 'agent not found or read-only', entries: [], usage: { current: 0, limit: 0 } };
  if (_normalizeRuntime(target.data.runtime)?.kind === 'p3394-gateway') return _agentMemoryNotSupportedForExternalResult();

  const fileRes = removeAgentEntry(userId, agentId, oldText);
  if (fileRes.ok) {
    _invalidateAgentListCacheForUser(userId);
    return fileRes;
  }
  if (target.source !== 'custom') return fileRes;

  const data = target.data;
  const profile = normalizeAgentProfile(data);
  const memory = profile?.memory || [];
  const needle = String(oldText || '').trim();
  const nextMemory = memory.filter((entry) => {
    const text = `${entry.title || ''}\n${entry.description || ''}`.trim();
    return !needle || !text.includes(needle);
  });
  if (nextMemory.length === memory.length) return fileRes;

  const rawProfile = _plainObj((data as any).profile) || {};
  if (nextMemory.length) {
    (data as any).profile = { ...rawProfile, memory: nextMemory };
  } else {
    const { memory: _removed, ...rest } = rawProfile;
    if (Object.keys(rest).length) (data as any).profile = rest;
    else delete (data as any).profile;
  }
  bumpAgentSpecRevision(data);
  data.updated_at = nowIso();
  await writeJson(target.file, data);
  _invalidateAgentListCacheForUser(userId);
  return listAgentEntries(userId, agentId);
}

export async function updateCustomAgentMemory(agentId: string, oldText: string, content: string) {
  const userId = getActiveUserId();
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentsDir(userId)).runExclusive(() => updateCustomAgentMemoryAdmitted(userId, agentId, oldText, content)));
}

async function updateCustomAgentMemoryAdmitted(userId: string, agentId: string, oldText: string, content: string) {
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id', entries: [], usage: { current: 0, limit: 0 } };
  const target = await _resolveAgentMemoryTarget(userId, agentId);
  if (!target) return { ok: false, error: 'agent not found or read-only', entries: [], usage: { current: 0, limit: 0 } };
  if (_normalizeRuntime(target.data.runtime)?.kind === 'p3394-gateway') return _agentMemoryNotSupportedForExternalResult();
  const res = replaceAgentEntry(userId, agentId, oldText, content);
  if (res.ok) _invalidateAgentListCacheForUser(userId);
  return res;
}

export async function recordAgentRuntimeStats(
  userId: string,
  agentId: string,
  result: { duration_ms?: unknown; durationMs?: unknown; success?: unknown; aborted?: unknown; errored?: unknown; status?: unknown } = {},
): Promise<{ ok: boolean; error?: string; stats?: AgentRuntimeStats }> {
  if (!agentId || !safeId(agentId)) return { ok: false, error: 'invalid agent_id' };
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(agentRuntimeStatsFile(userId, agentId)).runExclusive(async () => {
      const agent = await getAgentForUser(userId, agentId);
      if (!agent) return { ok: false as const, error: 'agent not found' };

      const raw = await readJson(agentRuntimeStatsFile(userId, agentId));
      const device = getCurrentDevice();
      const statsFile = recordAgentRuntimeStatsForDevice(raw, device.id || device.name, result, nowIso());
      await writeJson(agentRuntimeStatsFile(userId, agentId), statsFile);
      _invalidateAgentListCacheForUser(userId);
      return { ok: true as const, stats: normalizeAgentRuntimeStats(statsFile) };
    }));
}

export async function deleteCustomAgentForUser(userId: string, agentId: string): Promise<boolean> {
  if (!safeId(userId) || !safeId(agentId)) return false;
  const existing = await getAgentRuntimeSpecForUser(userId, agentId);
  if (existing && existing.source !== 'custom') return false;
  const dir = agentDir(userId, agentId);
  if (!fs.existsSync(dir)) return false;
  // Wipe the whole `agents/<aid>/` directory in one shot — agent.json,
  // legacy meta/, and skills/ all live inside the user-deleted agent.
  try { await fsp.rm(dir, { recursive: true, force: true }); }
  catch (err) { log.warn(`rm failed ${dir}: ${(err as Error).message}`); return false; }
  _invalidateAgentListCacheForUser(userId);

  const chatDir = userAgentChatDir(userId, agentId);
  if (fs.existsSync(chatDir)) {
    try { await fsp.rm(chatDir, { recursive: true, force: true }); }
    catch (err) { log.warn(`rm failed user=${userId} agent=${agentId}: ${(err as Error).message}`); }
    invalidateLineCount(path.join(chatDir, 'chat.jsonl'));
  }
  const sessionId = defaultAgentEditSessionId(agentId);
  try { evictSession(sessionId); } catch { /* cache may not hold it */ }
  try { await fsp.unlink(userSessionFile(userId, sessionId)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`session unlink user=${userId} agent=${agentId}: ${(err as Error).message}`);
    }
  }
  try { _deleteAgentRuntimeConfigEntry(userId, agentId); }
  catch (err) { log.warn(`runtime config cleanup user=${userId} agent=${agentId}: ${(err as Error).message}`); }
  if (isP3394GatewayAgent(existing)) await gatewayCatalogChanged?.(userId);
  log.info(`deleted user=${userId} id=${agentId}`);
  return true;
}

export async function deleteCustomAgent(agentId: string): Promise<boolean> {
  return deleteCustomAgentForUser(getActiveUserId(), agentId);
}

// ─────────────────────────────────────────────────────────────────────────
// 4. Inline edit chat (per user × agent)
// ─────────────────────────────────────────────────────────────────────────

// Single outer container: `<agent>...</agent>`. Inside: child tags `<name>`,
// `<description>`, `<icon>`, `<workflow>`, `<skills>`, `<inputs>`. One
// container per turn gives us atomic extraction (all fields in or none) and
// a single placeholder to stream-hide. Shared between agent-edit chat and main-chat
// quick-create; see the "Create agent" section of
// `chat_agent_setup.md` / `chat_commander.md`.
const AGENT_CHILD_RE = (tag: string) => new RegExp(`<${tag}>([\\s\\S]*?)<\\/${tag}>`);

const AGENT_CATEGORY_CODE_RE = /^[a-z][a-z0-9_-]{0,79}$/;

export interface ExtractedFields {
  /** Parsed from `<agent_id>` inside `<agent>`. Present → commander wants to
   * patch this existing custom agent (main-chat edit flow); absent → create
   * a brand-new agent. The agent-edit-chat surface ignores this field — the
   * target id is supplied by URL context, the LLM never writes it. Body
   * must pass `safeId`; otherwise the key is dropped (mis-spelled id should
   * NOT silently fall through to the create branch). */
  agent_id?: string;
  name?: string;
  description?: string;
  description_zh?: string;
  description_en?: string;
  /** Parsed only when the model emits a token from the avatar catalog. */
  icon?: string;
  workflow?: string;
  /** Parsed from independent `<knowhow>` / `<standards>` line lists.
   *  JSON arrays and legacy `<profile>` remain accepted for compatibility. */
  knowhow?: string[];
  standards?: string[];
  /** Parsed from `<tools>` inside `<agent>`. Empty tag body -> explicit zero. */
  tools?: string[];
  /** Parsed from `<skills>` inside `<agent>`. Empty tag body → `[]` (explicit
   * zero). Absent tag → key omitted (leave `skill_list` untouched). */
  skill_list?: string[];
  /** Parsed from `<inputs>` inside `<agent>`. Empty body → `[]` (explicit
   * zero). Absent or malformed JSON → key omitted. */
  inputs?: AgentInput[];
  /** Parsed from `<interactive>` inside `<agent>`. Body must be `true` or
   * `false` (case-insensitive); anything else → key omitted (leave the
   * existing flag untouched). */
  interactive?: boolean;
  /** Parsed from `<category>` inside `<agent>`. Candidate membership is
   *  prompt-time dynamic; parsing only enforces a safe code shape. */
  category?: string;
  /** Optional Creator authoring mode. Unknown values are ignored. */
  mode?: 'direct' | 'governed';
}

function _parseAgentBlock(inner: string): ExtractedFields {
  const fields: ExtractedFields = {};
  const aidM = inner.match(AGENT_CHILD_RE('agent_id'));
  if (aidM) {
    const v = aidM[1].trim();
    if (safeId(v)) fields.agent_id = v;
  }
  const nameM = inner.match(AGENT_CHILD_RE('name'));
  if (nameM) {
    const v = nameM[1].trim();
    if (v) fields.name = v;
  }
  const descM = inner.match(AGENT_CHILD_RE('description'));
  if (descM) {
    const v = descM[1].trim();
    if (v) fields.description = v;
  }
  const descZhM = inner.match(AGENT_CHILD_RE('description_zh'));
  if (descZhM) {
    const v = descZhM[1].trim();
    if (v) fields.description_zh = v;
  }
  const descEnM = inner.match(AGENT_CHILD_RE('description_en'));
  if (descEnM) {
    const v = descEnM[1].trim();
    if (v) fields.description_en = v;
  }
  const iconM = inner.match(AGENT_CHILD_RE('icon'));
  if (iconM) {
    const v = iconM[1].trim();
    if (avatars.isKnownIcon(v) && v !== avatars.getCatalog().commander_default.icon) {
      fields.icon = v;
    }
  }
  const wfM = inner.match(AGENT_CHILD_RE('workflow'));
  if (wfM) {
    const v = wfM[1].trim();
    if (v) fields.workflow = v;
  }
  const profileM = inner.match(AGENT_CHILD_RE('profile'));
  if (profileM) {
    const trimmed = profileM[1].trim();
    if (trimmed) {
      try {
        const parsed = JSON.parse(trimmed);
        const profile = normalizeAgentProfile({ profile: parsed });
        if (profile?.knowhow) fields.knowhow = profile.knowhow;
        if (profile?.standards) fields.standards = profile.standards;
      } catch (err) {
        log.warn(`<profile> JSON parse failed: ${(err as Error).message}`);
      }
    }
  }
  const parseTextListBody = (body: string, tag: 'knowhow' | 'standards'): string[] | undefined => {
    const trimmed = body.trim();
    if (trimmed === '' || trimmed === '[]') return [];
    if (/^[\[{]/.test(trimmed)) {
      try {
        return _profileTextList(JSON.parse(trimmed), 16);
      } catch (err) {
        log.warn(`<${tag}> JSON parse failed: ${(err as Error).message}`);
        return undefined;
      }
    }
    const out: string[] = [];
    const seen = new Set<string>();
    for (const rawLine of body.split(/\r?\n/)) {
      const line = rawLine.replace(/^\s*(?:[-*•]|\d+[.)])\s+/, '');
      const text = _cleanProfileString(line, 220);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      out.push(text);
      if (out.length >= 16) break;
    }
    return out.length ? out : undefined;
  };

  const knowhowM = inner.match(AGENT_CHILD_RE('knowhow'));
  if (knowhowM) {
    const knowhow = parseTextListBody(knowhowM[1], 'knowhow');
    if (knowhow) fields.knowhow = knowhow;
    else if (knowhowM[1].trim() === '' || knowhowM[1].trim() === '[]') fields.knowhow = [];
  }
  const standardsM = inner.match(AGENT_CHILD_RE('standards'));
  if (standardsM) {
    const standards = parseTextListBody(standardsM[1], 'standards');
    if (standards) fields.standards = standards;
    else if (standardsM[1].trim() === '' || standardsM[1].trim() === '[]') fields.standards = [];
  }
  const toolM = inner.match(AGENT_CHILD_RE('tools'));
  if (toolM) {
    fields.tools = toolM[1]
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && safeId(s));
  }
  const skM = inner.match(AGENT_CHILD_RE('skills'));
  if (skM) {
    // One skill_id per line; empty body / all-blanks → explicit []
    // (zero skills). Non-safeId entries are dropped with no warning.
    fields.skill_list = skM[1]
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && (safeId(s) || isKnownBuiltinRef(s)));
  }
  const inM = inner.match(AGENT_CHILD_RE('inputs'));
  if (inM) {
    const trimmed = inM[1].trim();
    if (trimmed === '' || trimmed === '[]') {
      fields.inputs = [];
    } else {
      try {
        const parsed = JSON.parse(trimmed);
        fields.inputs = validateAgentInputs(parsed);
      } catch (err) {
        log.warn(`<inputs> JSON parse failed: ${(err as Error).message}`);
        // Leave fields.inputs unset — malformed JSON shouldn't erase the
        // previous schema; let the next turn re-emit and fix it.
      }
    }
  }
  const itM = inner.match(AGENT_CHILD_RE('interactive'));
  if (itM) {
    const v = itM[1].trim().toLowerCase();
    if (v === 'true') fields.interactive = true;
    else if (v === 'false') fields.interactive = false;
    // Any other body → leave key omitted; previous flag survives.
  }
  const catM = inner.match(AGENT_CHILD_RE('category'));
  if (catM) {
    const v = catM[1].trim().toLowerCase();
    if (AGENT_CATEGORY_CODE_RE.test(v)) fields.category = v;
  }
  const modeM = inner.match(AGENT_CHILD_RE('mode'));
  if (modeM) {
    const v = modeM[1].trim().toLowerCase();
    if (v === 'direct' || v === 'governed') fields.mode = v;
  }
  return fields;
}

/**
 * Extract every `<agent>...</agent>` container in emission order. Each
 * block is parsed independently; a malformed sub-tag in one block does
 * not affect the others. Returns `blocks: []` when no container exists.
 */
export function extractAgentFieldBlocks(
  text: string,
): { cleanText: string; blocks: ExtractedFields[] } {
  if (!text || text.indexOf('<agent') < 0) return { cleanText: text, blocks: [] };
  const ranges = findOuterTagRanges(text, 'agent');
  if (!ranges.length) return { cleanText: text, blocks: [] };
  const blocks: ExtractedFields[] = [];
  let cleaned = '';
  let cursor = 0;
  for (const [s, e] of ranges) {
    cleaned += text.slice(cursor, s);
    const block = text.slice(s, e);
    if (block.endsWith('</agent>')) {
      const openEnd = block.indexOf('>');
      if (openEnd >= 0) {
        const inner = block.slice(openEnd + 1, block.length - '</agent>'.length);
        blocks.push(_parseAgentBlock(inner));
      }
    }
    cursor = e;
  }
  cleaned += text.slice(cursor);
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();
  return { cleanText: cleaned, blocks };
}

function agentChatDir(userId: string, agentId: string): string {
  const d = userAgentChatDir(userId, agentId);
  return d;
}

function agentChatMsgsPath(userId: string, agentId: string): string {
  return path.join(agentChatDir(userId, agentId), 'chat.jsonl');
}

function agentChatMetaPath(userId: string, agentId: string): string {
  return path.join(agentChatDir(userId, agentId), 'chat.json');
}

function defaultAgentEditSessionId(agentId: string): string {
  return `agent-${agentId}`;
}

async function loadAgentChatMeta(userId: string, agentId: string): Promise<AgentChatMeta> {
  const p = agentChatMetaPath(userId, agentId);
  if (!fs.existsSync(p)) return {};
  try {
    const data: any = await readJson(p);
    return (data && typeof data === 'object') ? (data as AgentChatMeta) : {};
  } catch { return {}; }
}

async function saveAgentChatMeta(userId: string, agentId: string, meta: AgentChatMeta): Promise<void> {
  await withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentChatDir(userId, agentId)).runExclusive(() =>
      writeJson(agentChatMetaPath(userId, agentId), meta)));
}

export async function getAgentChatMessages(userId: string, agentId: string, limit = 500): Promise<any[]> {
  if (!isAgentChatDispatchable(await getAgentDispatchPolicy(userId, agentId))) return [];
  return readJsonl(agentChatMsgsPath(userId, agentId), limit);
}

async function _appendAgentChatMessage(userId: string, agentId: string, record: any): Promise<void> {
  await withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentChatDir(userId, agentId)).runExclusive(() =>
      appendJsonlAtomic(agentChatMsgsPath(userId, agentId), record)));
}

export async function clearAgentChat(userId: string, agentId: string): Promise<boolean> {
  return withAssistantLifecycleAdmission(userId, agentId, () =>
    fileEditLock(userAgentChatDir(userId, agentId)).runExclusive(() => clearAgentChatAdmitted(userId, agentId)));
}

async function clearAgentChatAdmitted(userId: string, agentId: string): Promise<boolean> {
  if (!isAgentChatDispatchable(await getAgentDispatchPolicy(userId, agentId))) return false;
  const agent = await getAgentForUser(userId, agentId);
  // Custom agents always allow clearing; built-in chat dirs only exist when
  // dev mode has been editing them — allow clearing those too.
  if (!agent) return false;
  if (agent.source !== 'custom' && !false) return false;
  for (const p of [agentChatMsgsPath(userId, agentId), agentChatMetaPath(userId, agentId)]) {
    if (fs.existsSync(p)) {
      try { await fsp.unlink(p); }
      catch (err) { log.warn(`rm failed ${p}: ${(err as Error).message}`); }
    }
  }
  invalidateLineCount(agentChatMsgsPath(userId, agentId));
  // Also evict + drop the core-agent persistent session jsonl. Without this
  // the LLM retains its full prior context even though the UI history is
  // empty — same bug pattern as clearSkillChat (paths from before a
  // promote-to-builtin survive in the LLM's memory).
  const sessionId = defaultAgentEditSessionId(agentId);
  try { evictSession(sessionId); } catch { /* not in cache */ }
  try { await fsp.unlink(userSessionFile(userId, sessionId)); }
  catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      log.warn(`session unlink user=${userId} agent=${agentId}: ${(err as Error).message}`);
    }
  }
  log.info(`cleared user=${userId} agent=${agentId}`);
  return true;
}

/**
 * Build the system prompt for the agent-edit chat. Includes the current
 * agent fields so the LLM always sees up-to-date state — re-run every turn.
 * Includes knowhow / standards / inputs / skill metadata so the editor can
 * preserve and complete the richer agent structure.
 */
export function buildAgentEditSystemPrompt(agent: {
  name?: string;
  /** Legacy single-language seed; auto-routed via Chinese-character heuristic. */
  description?: string;
  description_zh?: string;
  description_en?: string;
  icon?: string;
  workflow?: string;
  skill_list?: string[];
  inputs?: AgentInput[];
  profile?: AgentProfile;
  knowhow?: string[];
  standards?: string[];
  category?: string;
  interactive?: boolean;
  /** When the agent is CLI-backed, switch to `chat_agent_setup_cli.md`
   *  which omits workflow/skills authoring and tells the LLM not to
   *  emit those sub-tags. */
  runtime?: AgentRuntime;
}): string {
  // Resolve all three forms into a single legacy `$description` placeholder
  // (template still uses $description in this phase) plus the bilingual
  // pair for forward-compat. Phase 2 will split the template.
  const legacy = (agent.description || '').trim();
  const isChinese = /[一-鿿]/.test(legacy);
  const zh = (agent.description_zh || '').trim() || (legacy && isChinese ? legacy : '');
  const en = (agent.description_en || '').trim() || (legacy && !isChinese ? legacy : '');
  const display = legacy || zh || en;
  const isCli = agent.runtime?.kind === 'cli';
  // Pick the right template + the placeholder set it expects. The CLI
  // template doesn't reference `$workflow` (workflow is hidden for CLI
  // agents) but does reference the runtime cli + model so the LLM can
  // talk concretely about which CLI it is.
  const profile = normalizeAgentProfile({
    profile: agent.profile,
    knowhow: agent.knowhow,
    standards: agent.standards,
  });
  const knowhowText = profile?.knowhow?.length ? profile.knowhow.join('\n') : '(not provided)';
  const standardsText = profile?.standards?.length ? profile.standards.join('\n') : '(not provided)';
  const inputsJson = Array.isArray(agent.inputs) ? JSON.stringify(agent.inputs, null, 2) : '(not provided)';
  const skillsText = Array.isArray(agent.skill_list) ? agent.skill_list.join('\n') : '(not provided)';
  const body = isCli
    ? prompts.load('chat_agent_setup_cli', {
        // Runtime cli + model are deliberately NOT passed: the LLM is
        // told to stay CLI-agnostic in the description, and surfacing
        // the current binding tempts it to name the CLI inline (which
        // forbiddenly bakes a brand into the description).
        name: agent.name || '',
        description_zh: zh || '(not provided)',
        description_en: en || '(not provided)',
        inputs_json: inputsJson,
        category: agent.category || '(not provided)',
        interactive: agent.interactive === true ? 'true' : 'false',
      })
    : prompts.load('chat_agent_setup', {
        name: agent.name || '',
        description: display || '(not provided)',
        description_zh: zh || '(not provided)',
        description_en: en || '(not provided)',
        icon: avatars.isKnownIcon(agent.icon) ? agent.icon : '(not provided)',
        workflow: (agent.workflow || '').trim() || '(not provided)',
        skills: skillsText || '(not provided)',
        inputs_json: inputsJson,
        knowhow_text: knowhowText,
        standards_text: standardsText,
        category: agent.category || '(not provided)',
        interactive: agent.interactive === true ? 'true' : 'false',
      });
  const tail = buildLanguageDirective(getUiLanguage());
  return `${body}\n\n---\n\n${tail}\n\n---\n\n${buildRuntimeDatetimeBlock()}`;
}

export interface AgentEditResult {
  ok: boolean;
  message?: string;
  error?: string;
  updated?: ExtractedFields;
}

function agentEditAttachmentCid(agentId: string): string {
  return `agent-edit-${agentId}`;
}

async function buildAgentEditMessageWithAttachments(
  userId: string,
  agentId: string,
  content: string,
  attachments?: string[],
): Promise<{
  message: string;
  images: Array<{ data: string; mediaType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp' }>;
  attachmentNames: string[];
  attachmentCid: string;
  attachmentMetadata: { hasAttachments: boolean; attachmentTypes: string[] };
}> {
  const attachmentNames = Array.isArray(attachments)
    ? attachments.filter((n): n is string => typeof n === 'string' && !!n.trim())
    : [];
  const attachmentCid = agentEditAttachmentCid(agentId);
  if (!attachmentNames.length) {
    return {
      message: content,
      images: [],
      attachmentNames,
      attachmentCid,
      attachmentMetadata: { hasAttachments: false, attachmentTypes: [] },
    };
  }
  const { manifest, images, metadata } = await buildAttachmentManifest(userId, attachmentCid, attachmentNames);
  return {
    message: manifest ? `${manifest}\n${content}` : content,
    images,
    attachmentNames,
    attachmentCid,
    attachmentMetadata: metadata,
  };
}

function _trimText(raw: unknown, max = 2000): string {
  const s = typeof raw === 'string' ? raw.trim() : '';
  return s.length > max ? s.slice(0, max) : s;
}

function _clampLimit(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function buildAgentEditSkillSearchTool(uid: string): AgentTool {
  return {
    name: 'skill_search',
    description: [
      'Find skills contributed by the user\'s global skill folders when the listed skills do not cover the agent being authored.',
      'Returns each match\'s name, source, and SKILL.md path; read_file that path before referencing the skill in an agent workflow.',
      'Matching is keyword-based over names + descriptions, which may be English — if a user-language query returns nothing, retry once with English keywords before concluding none exist.',
      'This does NOT search the marketplace catalog and installs nothing.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Capability text matched against skill names and descriptions. Leave empty to list available global skills. Use the user language when possible.',
        },
        limit: {
          type: 'number',
          description: 'Maximum results to return (1-20). Default: 8.',
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const query = _trimText(input?.query, 300);
      const limit = _clampLimit(input?.limit, 8, 1, 20);
      try {
        const { skills: disabledSkillIds } = readDisabledSets(uid);
        const res = await searchOpenTierSkills(uid, query, limit, disabledSkillIds);
        return { content: JSON.stringify({ ok: true, query, ...res }) };
      } catch (err) {
        return { content: JSON.stringify({ ok: false, error: (err as Error).message || 'skill search failed' }), isError: true };
      }
    },
  };
}

function agentEditExtraTools(userId: string): AgentTool[] {
  return [buildAgentEditSkillSearchTool(userId)];
}

function agentEditReadOnlyRoots(userId: string, attachmentCid?: string): string[] {
  const roots = [
    userMarketplaceSkillsDir(userId),
    userSkillsDir(userId),
  ];
  try {
    roots.push(...openSkillReadRoots(userId));
  } catch (err) {
    log.warn(`agent edit open skill read roots unavailable: ${(err as Error).message}`);
  }
  if (attachmentCid) roots.push(chatAttachmentDirForConversation(userId, attachmentCid));
  return roots;
}

export async function sendToAgentEditChat(
  userId: string,
  agentId: string,
  content: string,
  opts: { attachments?: string[]; modelText?: string } = {},
): Promise<AgentEditResult> {
  if (!isAgentChatDispatchable(await getAgentDispatchPolicy(userId, agentId))) {
    return { ok: false, error: 'agent unavailable for ordinary chat' };
  }
  const agent = await getAgentForUser(userId, agentId);
  if (!agent) return { ok: false, error: 'agent not found' };
  if (agent.source !== 'custom' && !false) {
    return { ok: false, error: t('errors.builtin_agent_not_editable') };
  }
  // A late edit chat must not even append a user edit message after the Agent
  // entered deletion; the final definition write is separately locked.
  await assertAssistantLifecycleAvailable(userId, agentId);

  const meta = await loadAgentChatMeta(userId, agentId);
  const sessionId = meta.session_id || defaultAgentEditSessionId(agentId);

  const systemPrompt = buildAgentEditSystemPrompt(agent);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildAgentEditMessageWithAttachments(userId, agentId, modelContent, opts.attachments);
  const readOnlyRoots = agentEditReadOnlyRoots(
    userId,
    attachmentCtx.attachmentNames.length ? attachmentCtx.attachmentCid : undefined,
  );

  await _appendAgentChatMessage(userId, agentId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { chatWithModel } = require('../model/client');
  // Read-only access to the builtin skills root so the LLM can `read_file`
  // the `agent-creator` skill (the canonical authoring rules pointer in
  // `chat_agent_setup.md`). No write side — every mutation goes through
  // the `<agent>` container parser post-stream.
  const result = await chatWithModel({
    userId, message: attachmentCtx.message, sessionId, systemPrompt,
    agentName: 'cogseed_chat', timeout: 300,
    readOnlyExtraRoots: readOnlyRoots,
    extraTools: agentEditExtraTools(userId),
    attachmentMetadata: attachmentCtx.attachmentMetadata,
    ...(attachmentCtx.attachmentNames.length ? { images: attachmentCtx.images } : {}),
  });

  if (!result.ok) {
    const errMsg = `Model response failed: ${result.error || 'unknown'}`;
    await _appendAgentChatMessage(userId, agentId,
      { time: nowIso(), role: 'assistant', content: errMsg });
    return { ok: false, message: errMsg, error: result.error || '' };
  }

  const { cleanText, blocks } = extractAgentFieldBlocks(result.text);
  // Inline edit chat is bound to one agent; apply only the first block.
  const fields = blocks[0] || {};
  const updated: ExtractedFields = {};
  let dropped: string[] = [];
  if (Object.keys(fields).length) {
    await updateAgentSpecForUser(userId, agentId, fields);
    Object.assign(updated, fields);
    // 本机找不到的技能名不会被保存：告诉用户，而不是只写日志。
    dropped = await unresolvedSkillRefsForAgent(userId, agentId, fields.skill_list);
  }
  const replyText = dropped.length
    ? `${cleanText}\n\n${t('chat.agent_skills_dropped', { names: dropped.join('、') })}`
    : cleanText;

  await _appendAgentChatMessage(userId, agentId,
    { time: nowIso(), role: 'assistant', content: replyText });
  await saveAgentChatMeta(userId, agentId, { session_id: sessionId });

  return { ok: true, message: replyText, updated };
}

const MAX_AGENT_PROCESS_ITEMS = 300;

export async function* streamSendToAgentEditChat(
  userId: string, agentId: string, content: string,
  opts: { abortSignal?: AbortSignal; attachments?: string[]; modelText?: string } = {},
): AsyncGenerator<any, void, unknown> {
  if (!isAgentChatDispatchable(await getAgentDispatchPolicy(userId, agentId))) {
    yield { type: 'error', text: 'agent unavailable for ordinary chat' };
    yield { type: 'done' };
    return;
  }
  const agent = await getAgentForUser(userId, agentId);
  if (!agent) {
    yield { type: 'error', text: 'agent not found' };
    yield { type: 'done' };
    return;
  }
  if (agent.source !== 'custom' && !false) {
    yield { type: 'error', text: t('errors.builtin_agent_not_editable') };
    yield { type: 'done' };
    return;
  }

  const meta = await loadAgentChatMeta(userId, agentId);
  const sessionId = meta.session_id || defaultAgentEditSessionId(agentId);

  const systemPrompt = buildAgentEditSystemPrompt(agent);
  const modelText = typeof opts.modelText === 'string' ? opts.modelText.trim() : '';
  const modelContent = modelText || content;
  const attachmentCtx = await buildAgentEditMessageWithAttachments(userId, agentId, modelContent, opts.attachments);
  const readOnlyRoots = agentEditReadOnlyRoots(
    userId,
    attachmentCtx.attachmentNames.length ? attachmentCtx.attachmentCid : undefined,
  );

  await _appendAgentChatMessage(userId, agentId,
    {
      time: nowIso(), role: 'user', content,
      ...(modelText ? { model_text: modelText } : {}),
      ...(attachmentCtx.attachmentNames.length ? { attachments: attachmentCtx.attachmentNames, attachment_cid: attachmentCtx.attachmentCid } : {}),
    });

  const { streamChatWithModel } = await import('../model/client');
  let finalText: string | null = null;
  let errMsg: string | null = null;
  // Running assistant delta buffer. On user abort the IPC layer's `break`
  // triggers `return()` at the current yield, which skips the post-loop
  // append — finally salvages whatever was already rendered.
  let streamingText = '';
  const updated: ExtractedFields = {};
  const processItems: any[] = [];
  // conv-core 存储补差：同一事件流并行产出 chat_events 条目（含权威 timing
  // 与终态总耗时），与老格式一并持久化；历史重建优先消费新格式。
  const chatCollector = createProcessCollector({
    cid: `agent-edit-${agentId}`,
    actorId: agentId,
    turnId: `agent-edit-${agentId}-${Date.now().toString(36)}`,
  });

  try {
    for await (let event of streamChatWithModel({
      userId, message: attachmentCtx.message, sessionId, systemPrompt,
      agentName: 'cogseed_chat',
      cacheRetention: 'short',
      readOnlyExtraRoots: readOnlyRoots,
      extraTools: agentEditExtraTools(userId),
      attachmentMetadata: attachmentCtx.attachmentMetadata,
      ...(attachmentCtx.images.length ? { images: attachmentCtx.images } : {}),
      ...(opts.abortSignal ? { abortSignal: opts.abortSignal } : {}),
    }) as AsyncIterable<any>) {
      const etype = event.type;
      if (etype === 'delta' && typeof event.text === 'string') {
        streamingText += event.text;
      }
      // Domain events from field-block extraction are synthesized *before*
      // the transformed `final` yields, so they land in the process rail
      // above the assistant reply — same ordering as tool_start lines in
      // main chat. Populated only on the final-event branch below.
      const synthesizedProgress: string[] = [];
      if (etype === 'final') {
        const raw = event.text || '';
        const { cleanText, blocks } = extractAgentFieldBlocks(raw);
        // Inline edit chat is bound to one agent; apply only the first block.
        const fields = blocks[0] || {};
        if (Object.keys(fields).length) {
          await updateAgentSpecForUser(userId, agentId, fields);
          Object.assign(updated, fields);
          const droppedSkills = await unresolvedSkillRefsForAgent(userId, agentId, fields.skill_list);
          if (droppedSkills.length) {
            synthesizedProgress.push(t('process.agent.skills_dropped', { names: droppedSkills.join('、') }));
          }
          for (const k of ['name', 'workflow', 'category'] as const) {
            if (fields[k] !== undefined) {
              synthesizedProgress.push(t('process.agent.update_field', { field: k }));
            }
          }
          if (fields.knowhow !== undefined) {
            synthesizedProgress.push(t('process.agent.update_field', { field: 'knowhow' }));
          }
          if (fields.standards !== undefined) {
            synthesizedProgress.push(t('process.agent.update_field', { field: 'standards' }));
          }
          // Collapse description / description_zh / description_en into one
          // user-facing progress event — the user sees "description updated"
          // regardless of which language slot the LLM filled this turn.
          const descTouched = fields.description !== undefined
            || fields.description_zh !== undefined
            || fields.description_en !== undefined;
          if (descTouched) {
            synthesizedProgress.push(t('process.agent.update_field', { field: 'description' }));
          }
          if (fields.skill_list !== undefined) {
            synthesizedProgress.push(fields.skill_list.length
              ? t('process.agent.update_skills', { list: fields.skill_list.join(', ') })
              : t('process.agent.clear_skills'));
          }
          if (fields.inputs !== undefined) {
            synthesizedProgress.push(fields.inputs.length
              ? t('process.agent.update_inputs', { list: fields.inputs.map((i) => i.id).join(', ') })
              : t('process.agent.clear_inputs'));
          }
          if (fields.interactive !== undefined) {
            synthesizedProgress.push(t('process.agent.update_interactive', { value: String(fields.interactive) }));
          }
        }
        finalText = cleanText;
        event = { type: 'final', text: cleanText, updated };
      } else if (etype === 'error') {
        errMsg = `Model response failed: ${event.text || 'unknown'}`;
      }

      for (const text of synthesizedProgress) {
        if (processItems.length < MAX_AGENT_PROCESS_ITEMS) {
          processItems.push({ type: 'progress', text });
        }
        yield { type: 'progress', text };
      }

      if (processItems.length < MAX_AGENT_PROCESS_ITEMS) {
        if (etype === 'progress' && event.text) {
          processItems.push({ type: 'progress', text: event.text });
        } else if (etype === 'event') {
          const inner = event.event || {};
          if (inner.stream && inner.stream !== 'assistant') {
            processItems.push({ type: 'event', event: inner });
          }
        }
      }
      chatCollector.feed(event);
      yield event;
    }

  } catch (err) {
    log.error('stream failed:', err);
    const msg = (err as Error).message || String(err);
    errMsg = `Model response failed: ${msg}`;
    yield { type: 'error', text: msg };
  } finally {
    // Must live in finally: on user abort the IPC layer breaks out of the
    // for-await, which triggers `return()` on this generator — bypassing any
    // append placed after the loop. Keeping it here covers normal finish,
    // caught errors, and abort-driven returns alike.
    chatCollector.finish(
      opts.abortSignal?.aborted ? 'cancelled' : errMsg ? 'failed' : 'completed',
      errMsg || undefined,
    );
    const allItems = [...processItems, ...chatCollector.entries];
    const saved = allItems.length ? allItems : null;
    try {
      if (finalText !== null) {
        await _appendAgentChatMessage(userId, agentId,
          { time: nowIso(), role: 'assistant', content: finalText, ...(saved ? { process: saved } : {}) });
        await saveAgentChatMeta(userId, agentId, { session_id: sessionId });
      } else if (errMsg) {
        const partial = streamingText.trim();
        const content = partial ? `${streamingText}\n\n${errMsg}` : errMsg;
        await _appendAgentChatMessage(userId, agentId,
          { time: nowIso(), role: 'assistant', content, ...(saved ? { process: saved } : {}) });
      } else if (streamingText.trim() || processItems.length) {
        const content = streamingText.trim()
          ? `${streamingText}\n\n(reply interrupted)`
          : '(reply interrupted)';
        await _appendAgentChatMessage(userId, agentId,
          { time: nowIso(), role: 'assistant', content, ...(saved ? { process: saved } : {}) });
      }
    } catch (e) {
      log.warn(`persist agent chat assistant failed agent=${agentId}: ${(e as Error).message}`);
    }
  }
}

export function isValidAgentId(id: unknown): boolean {
  return typeof id === 'string' && id.length > 0 && safeId(id);
}

// ─────────────────────────────────────────────────────────────────────────
// 5. Quick-create agent from main chat
// ─────────────────────────────────────────────────────────────────────────

/**
 * Turn parsed `<agent>` container fields (from `extractAgentFieldBlocks`)
 * into a brand-new custom agent. Returns null if the mandatory fields
 * (name + workflow) are missing or the underlying create/update calls
 * fail — caller decides how to surface the failure to the user.
 *
 * Same container format as the agent-edit chat — parsing is shared
 * (`extractAgentFieldBlocks`), only the outcome differs: agent-edit
 * updates an existing agent, this one creates a fresh one.
 */
/** 生成 Agent 时的出生上下文。缺省表示调用方拿不到——这时不落继承记录，
 *  而不是落一份 origin 全空的假记录。 */
export interface CreateAgentInheritanceContext {
  userId: string;
  conversationId?: string;
  projectId?: string;
  workspaceId?: string;
  /** 不给就现采（个人本体分组）。给了就用给的，方便调用方先预览再生成。 */
  glossary?: AgentGlossaryEntry[];
  memoryRefs?: string[];
}

/** 把出生快照落盘。失败只 warn 不抛：Agent 已经建好了，
 *  继承记录写不进去不该让整个创建回滚——但缺失必须在读取侧显式可见
 *  （`readAgentInheritance` 返回 null，渲染层要和「继承为空」分开说）。 */
async function recordBirthInheritance(
  agent: Agent,
  workflow: string,
  context: CreateAgentInheritanceContext,
): Promise<void> {
  try {
    const [inheritance, { listAbilityAssets }] = await Promise.all([
      import('./agent_inheritance'),
      import('./cognition/asset-service'),
    ]);
    const collected = context.glossary === undefined || context.memoryRefs === undefined
      ? await inheritance.collectAgentBirthContext(context.userId)
      : { glossary: [], memoryRefs: [] };
    const glossary = context.glossary ?? collected.glossary;
    const memoryRefs = context.memoryRefs ?? collected.memoryRefs;
    await inheritance.recordAgentInheritance(context.userId, {
      agentId: agent.agent_id,
      rolePrompt: workflow,
      assets: await listAbilityAssets(context.userId),
      origin: {
        ...(context.conversationId ? { conversationId: context.conversationId } : {}),
        ...(context.projectId ? { projectId: context.projectId } : {}),
        ...(context.workspaceId ? { workspaceId: context.workspaceId } : {}),
      },
      ...(glossary.length ? { glossary } : {}),
      ...(memoryRefs.length ? { memoryRefs } : {}),
      createdAt: new Date().toISOString(),
    });
  } catch (err) {
    log.warn(`agent inheritance not recorded for ${agent.agent_id}: ${(err as Error).message}`);
  }
}

/**
 * 模型写进 `<skills>` 的名字里，本机解析不出来（因而不会保存）的那些。
 * 供调用方给用户一条提示——此前这些只会写一条 warn 日志，用户和创建师都不知道少了技能。
 * 与保存路径用同一份技能清单（`listSkillSpecsForAgentMetadata`）、同一个解析器。
 * 内置能力（`builtin:`）有自己的规则，不在这里报。
 */
export async function unresolvedSkillRefsForAgent(
  userId: string,
  agentId: string,
  requested: unknown,
): Promise<string[]> {
  if (!Array.isArray(requested)) return [];
  const refs = requested.filter((x): x is string => typeof x === 'string' && x.trim() !== '' && !x.startsWith('builtin:'));
  if (!refs.length) return [];
  try {
    const specs = await listSkillSpecsForAgentMetadata(userId, { forAgentId: agentId });
    return resolveSkillAllowlistRefs(specs, refs).unknown;
  } catch {
    return [];
  }
}

export async function createAgentFromBlocks(
  userId: string,
  fields: ExtractedFields,
  inheritance?: CreateAgentInheritanceContext,
): Promise<Agent | null> {
  if (!safeId(userId)) return null;
  const name = (fields.name || '').trim();
  const workflow = (fields.workflow || '').trim();
  const category = fields.category
    ? normalizeMarketplaceCategoryCode(fields.category)
    : DEFAULT_MARKETPLACE_CATEGORY_CODE;
  if (!name || !workflow) return null;
  const description = (fields.description || '').trim();
  const description_zh = (fields.description_zh || '').trim();
  const description_en = (fields.description_en || '').trim();

  const created = await createCustomAgentForUser(userId, {
    name, description, description_zh, description_en, workflow, category,
    ...(fields.icon ? { icon: fields.icon } : {}),
    ...(fields.knowhow ? { knowhow: fields.knowhow } : {}),
    ...(fields.standards ? { standards: fields.standards } : {}),
    ...(typeof fields.interactive === 'boolean' ? { interactive: fields.interactive } : {}),
  });
  if (!created) return null;
  // Fold optional skill_list + inputs in via updateCustomAgent so the
  // closure expansion / input validation happens in one place.
  const updates: UpdateAgentFields = {};
  if (Array.isArray(fields.skill_list)) updates.skill_list = fields.skill_list;
  if (Array.isArray(fields.inputs)) updates.inputs = fields.inputs;
  if (Array.isArray(fields.knowhow)) updates.knowhow = fields.knowhow;
  if (Array.isArray(fields.standards)) updates.standards = fields.standards;
  const agent = Object.keys(updates).length
    ? (await updateCustomAgentForUser(userId, created.agent_id, updates)) || created
    : created;
  // 出生快照在 skill_list/inputs 折叠之后才记，这样 rolePrompt 与最终落盘的
  // workflow 一致；没有上下文就不记，读取侧会把「没有记录」和「继承为空」分开展示。
  if (inheritance) await recordBirthInheritance(agent, workflow, { ...inheritance, userId });
  return agent;
}

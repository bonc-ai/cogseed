/**
 * Local-machine tool wrappers injected into every AgentRunner built by
 * this app.
 *
 * Local-machine tools:
 *   - `bash`          — overrides core-agent's builtin (last-write-wins in
 *                       AgentRunner's tool map). Same schema; tighter
 *                       English description; permission-gated.
 *   - `write_file`    — same pattern as bash. On success, invokes
 *                       `onFileWritten(absPath)` so the caller (chats.ts)
 *                       can accumulate a produced-files list to attach to
 *                       the assistant message. Conflict-uniquifies the
 *                       basename (`-2 / -3 / ...`) when the target path
 *                       already exists AND the caller's `hasProducedPath`
 *                       does not claim it (i.e. it's not our own prior
 *                       write being refined). The rename is surfaced via a
 *                       `<file-renamed>` block in the tool result.
 *   - `edit_file`     — in-place `old_string → new_string` replacement on
 *                       an existing text file. Sandbox-checked
 *                       (workspace + current attachment dir + extraRoots);
 *                       does NOT uniquify (semantics are "modify
 *                       existing"); non-text/extracted kinds rejected; on
 *                       success fires `onFileWritten` so the UI can show
 *                       the green chip. Companion to `write_file` for
 *                       cheap targeted edits without a full overwrite.
 *   - `markdown_to_pdf` — built-in PDF channel (no pandoc/wkhtmltopdf
 *                       dependency). Renders via util/md-to-pdf +
 *                       Electron's webContents.printToPDF.
 *   - `html_to_pdf`   — same, for hand-crafted HTML input.
 *   - `interactive_cli_*` — live stdin/stdout sessions for CLIs that need
 *                       user interaction such as OAuth codes or setup prompts.
 *
 * Permission gate: every execute() re-reads the local access mode so a
 * mid-conversation settings change takes effect on the next tool call without
 * a rebuild.
 *
 * Note on naming: the two override tools MUST keep the exact core-agent
 * names (`bash` / `write_file`) or the LLM will see both — broken.
 *
 * Note on `bash`: shell-side writes (`cat > foo.py`, `tee`, document
 * generators, etc.) still bypass write_file's conflict protection. Bash
 * auto-reports files created / modified under the current conversation
 * workspace, exposed to scripts as `COGSEED_OUTPUT_DIR`.
 */

import * as crypto from 'node:crypto';
import { createBackgroundRunTools } from './background-run-tools.js';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { withSourceEvidence } from '../../util/source-evidence';
import { spawn } from 'node:child_process';

import type { AgentTool, ToolContext, ToolResult } from '#core-agent';
import type { OntologyMarkdownWriteInput, OntologyOperationDecision } from '../../features/cognition/ontology/operation-guard';
import {
  BASH_PROGRESS_INTERVAL_MS,
  bashTool as coreBashTool,
  normalizeBashTimeoutMs,
  writeFileTool as coreWriteFileTool,
} from '../../../core-agent/src/tools/builtin';
import { buildSandboxEnv, decodeProcessOutput, DEFAULT_SANDBOX_EXEC, killProcessTree, STRICT_SANDBOX_ENV, STRICT_SANDBOX_SCRATCH_DIRNAME } from '../../../core-agent/src/sandbox/executor';
import { windowsStrongSandboxAvailable } from '../../../core-agent/src/sandbox/windows-sandbox';
import {
  ProcessOutputCapture,
  discardStreamedToolOutput,
  type CapturedProcessOutput,
} from '../../../core-agent/src/sandbox/output-capture';
import {
  getLocalExecGranted,
  getLocalExecMode,
  localAccessAllowsOutsideWorkspace,
  localAccessRequiresSensitiveApproval,
} from '../../features/permissions';
import { classifyConfiguredBashCommand, sensitivePathReasons, type LocalAccessRiskCategory } from '../../features/local_access_policy';
import { classifyBashCommand } from './bash-risk';
import { literalMarkdownLoopBase, markdownCatCommand } from './bash-read-guidance';
import { requestBashDecision } from './bash-permissions';
import { markdownToPdf, htmlToPdf } from '../../util/md-to-pdf';
import { uniquifyPath, renderRenameSignal } from '../../util/uniquify-path';
import { canonicalizePath, isPathAllowed } from '../../util/path-sandbox';
import { skillReferencesInText } from '../../features/expert_signals/skill_path';
import type { SkillInvokeTrigger, SkillSystem } from '../../features/expert_signals/types';
import { kindOf } from '../../features/file_indexer';
import { getWorkspacePath } from '../../features/user_workspace';
import {
  userMarketplaceAgentsDir,
  userMarketplaceSkillsDir,
  userSystemSkillsDir,
  userSkillsDir,
} from '../../paths';
import { chatAttachmentDirForConversation } from '../../util/project-layout';
import * as chatArtifacts from '../../features/chat_artifacts';
import { warmConversationSpace } from '../../features/chat_attachments';
import { finalizeProducedArtifact, producedDocumentFooterText } from '../../features/produced_output_hooks';
import { disabledHubSkillIds } from '../../features/marketplace/installed-version';
import { readDisabledSets } from '../../features/component_enabled';
import {
  cancelConfirmation as cancelDeleteConfirmation,
  consumeGrantedConfirmation,
  requestConfirmation as requestDeleteConfirmation,
  waitForConfirmationVisible as waitForDeleteConfirmationVisible,
} from './delete-file-confirm';
import { fileEditLock } from '../../util/locks';
import { checkEditFreshness, recordRead } from './read-tracker';
import { createLogger } from '../../logger';
import { logErrorRef, logPathRef, maskId } from '../../util/log-redact';
import { t } from '../../i18n';
import * as executionLog from '../../features/execution_log';
import * as commandIntent from '../../features/command_intent';
import {
  closeInteractiveCliSession,
  readInteractiveCliSession,
  sendInteractiveCliInput,
  startInteractiveCliSession,
} from './interactive-cli-sessions';
import type { InteractiveCliSessionView } from './interactive-cli-sessions';
import {
  browserAutomationHitWaf,
  browserRuntimeInstallRequiresExplicitRequest,
} from './browser-automation-guard';

import type { ShellApprovalInput, ShellApprovalDecision, ShellApprovalGrant } from '../client';
import { runWithRuntimeActionApprovalGrant } from '../../features/cogseed_runtime/kernel/tools/action-approval';

const log = createLogger('local-tools');

export interface LocalToolsOpts {
  /** Single authorized root for a trusted inbound A2A reception turn. When set,
   *  it replaces the union of workspace/attachment/extra roots and ignores the
   *  global local-access mode; writes still need the receiver's per-action
   *  approval. Ordinary local turns never set it. */
  receptionRoot?: string;
  /** Host-owned deny-only check after sandbox admission and before final bytes
   * are written. It neither changes the bytes nor grants filesystem access. */
  beforeUnverifiedAction?: (toolName: string, input: Record<string, unknown>) => Promise<ToolResult | undefined>;
  /** 宿主注入的逐次审批（A2A 接待用）：返回拒绝码表示本人没有批准这次写入。
   *  由 group_chat 在接访会话里注入，普通会话不传——写路径行为保持不变。 */
  beforeWriteApproval?: (input: { toolName: 'write_file' | 'edit_file'; path: string; content: string }) => Promise<string | null>;
  beforeShellApproval?: (input: ShellApprovalInput) => Promise<ShellApprovalDecision>;
  beforeMarkdownWrite?: (input: Pick<OntologyMarkdownWriteInput, 'operation' | 'path' | 'content'>) => Promise<OntologyOperationDecision>;
  /** Host shell platform override for deterministic wrapper integration tests.
   *  Production callers omit this and use `process.platform`. */
  hostPlatform?: NodeJS.Platform;
  /** Active uid. Used by `edit_file` to resolve workspace + attachment
   *  sandbox roots; also reserved for future tools that need user-scoped
   *  resolution. Optional so the catalog drift test can call
   *  `createLocalTools({})` without runtime user state. */
  userId?: string;
  /** Current conversation id. Used by `edit_file` to add the current
   *  conv's attachment dir to the sandbox. Without it, only the workspace
   *  (+ extraRoots) is editable. Also the storage key for `create_artifact`
   *  (artifacts live under `chat_artifacts/<cid>/`); the tool errors out
   *  when it's missing. */
  cid?: string;
  /** 每会话访问权限模式（full / auto_approve / ask）。`full` / `auto_approve`
   *  直接放行敏感操作，`ask` / 未设置走弹窗。 */
  permissionMode?: 'full' | 'auto_approve' | 'ask';
  /** Stable id for the current actor/model turn. Renderer uses this to group
   *  only delete confirmations produced by that same turn. */
  turnId?: string;
  /** The actor id producing this turn (an agent's id, or `''` for the
   *  group-chat commander / edit chats). Stamped into `create_artifact`'s
   *  metadata so the renderer knows which actor to route an interaction
   *  result back to. */
  agentId?: string;
  /** Display name for the bash risk-permission dialog. Falls back to
   *  `agentId` when absent. */
  agentName?: string;
  /** Project id of the current conversation, when it belongs to one.
   *  Threaded through from group_chat at runTurn so workspace resolution
   *  picks up the project-scoped selection (per CLAUDE.md projects feature).
   *  Empty / missing → default-scope workspace. */
  projectId?: string;
  /** Extra absolute directory roots `edit_file` should treat as in-scope
   *  on top of workspace + attachment. Used by skill-edit / agent-edit
   *  chats so the LLM can edit files inside the skill / agent dir. */
  extraRoots?: readonly string[];
  /** Fires after a successful bash command references concrete skill package
   *  paths; the bus turns each (system, skill_id) into a `skill_invoked`
   *  signal with trigger `bash_path`. */
  onSkillInvoked?: (skill_id: string, system: SkillSystem, trigger: SkillInvokeTrigger) => void;
  /** Extra roots that read tools may expose but local execution must never
   *  mutate. This is a deny-only lane: it does not make paths readable or
   *  writable for localTools, and it overrides all-files access modes. */
  readOnlyExtraRoots?: readonly string[];
  /** Fires with absolute path after every successful write (write_file,
   * edit_file, markdown_to_pdf, html_to_pdf). Lets chats.ts surface
   * produced files to the UI. */
  onFileWritten?: (absPath: string) => void | Promise<void>;
  /** Validates and records the complete list declared through
   * `publish_outputs`; returns only paths accepted by the active turn. */
  onOutputsPublished?: (absPaths: string[]) => string[] | Promise<string[]>;
  /** Fires after a successful `create_artifact` call. The caller (group_chat
   *  bus) collects these per turn and attaches `message.artifacts` to the
   *  assistant record so the renderer embeds each one in the bubble. */
  onArtifactCreated?: (a: { id: string; title: string }) => void;
  /** Predicate: returns true when the given absolute path was already
   *  written by this caller in the current scope (typically: a Set
   *  populated by `onFileWritten` this turn). When true, the wrapped
   *  tool overwrites in place — the refinement pattern. When false /
   *  absent, an existing file at the target is treated as a foreign
   *  collision and uniquify (`-2 / -3 / ...`) kicks in. Consumed by
   *  `write_file` / `markdown_to_pdf` / `html_to_pdf`; `edit_file`
   *  ignores it (its semantics is "modify existing", uniquify would be
   *  wrong). */
  hasProducedPath?: (absPath: string) => boolean;
}

const DENY_MESSAGE =
  'E_TOOL_EXECUTION_ACCESS_DISABLED: Tool execution access is disabled, so command execution, file writes, PDFs, images, and local artifacts were not created. ' +
  'Ask the user to open Settings > Tool Execution Access and enable "Enable Tool Execution Access", then retry. ' +
  'Do not claim any file, PDF, image, or interactive app has already been created.';

function deniedResult(): ToolResult {
  return { content: DENY_MESSAGE, isError: true };
}

function resolveAbs(ctx: ToolContext, p: string): string {
  return path.resolve(ctx.workingDir ?? '.', p);
}

/**
 * Fail-closed resolution of the trusted-reception ceiling.
 *
 * `absent` = ordinary local turn (existing behaviour unchanged). `unavailable`
 * = a scope was requested but cannot be proven (missing/non-directory/relative
 * root): every caller must refuse instead of falling back to the default
 * workspace or an allow-all access mode.
 */
type ReceptionRootResolution =
  | { kind: 'absent' }
  | { kind: 'root'; root: string }
  | { kind: 'unavailable'; error: string };

function resolveReceptionRoot(raw: string | undefined): ReceptionRootResolution {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return { kind: 'absent' };
  if (!path.isAbsolute(trimmed)) {
    return {
      kind: 'unavailable',
      error: errText(
        'E_RECEPTION_ROOT_UNAVAILABLE',
        `the trusted reception root is not an absolute path (${trimmed}); refusing instead of falling back to another scope.`,
      ),
    };
  }
  let st: fs.Stats;
  try { st = fs.statSync(trimmed); }
  catch (err) {
    return {
      kind: 'unavailable',
      error: errText(
        'E_RECEPTION_ROOT_UNAVAILABLE',
        `the confirmed reception root does not exist or is not stat-able (${trimmed}): ${(err as Error).message}. Refusing; do not retry with another root.`,
      ),
    };
  }
  if (!st.isDirectory()) {
    return {
      kind: 'unavailable',
      error: errText(
        'E_RECEPTION_ROOT_UNAVAILABLE',
        `the confirmed reception root is not a directory (${trimmed}). Refusing; do not retry with another root.`,
      ),
    };
  }
  return { kind: 'root', root: canonicalizePath(trimmed) };
}

/** Path out of the reception ceiling, independent of the global access mode. */
function receptionScopeError(root: string, abs: string): string {
  return errText(
    'E_PATH_OUT_OF_SCOPE',
    `path is outside the confirmed reception root ${root}: ${abs}. A trusted reception turn may only touch that single root, even when the current access mode allows other paths.`,
  );
}

function isMineFor(opts: LocalToolsOpts): (p: string) => boolean {
  const fn = opts.hasProducedPath;
  return (p) => {
    if (fn?.(p)) return true;
    return !!opts.extraRoots?.length && isPathAllowed(path.resolve(p), opts.extraRoots);
  };
}

function errText(code: string, msg: string): string {
  return `${code}: ${msg}`;
}

async function markdownWritePreflight(opts: LocalToolsOpts, operation: 'write_file' | 'edit_file', absPath: string, content: string): Promise<ToolResult | undefined> {
  if (!opts.beforeMarkdownWrite || !['.md', '.markdown'].includes(path.extname(absPath).toLowerCase())) return undefined;
  try {
    const decision = await opts.beforeMarkdownWrite({ operation, path: absPath, content });
    if (decision.allowed) return undefined;
    const missing = decision.checks.filter(check => check.status === 'blocked' && check.reasonCode === 'required_section_missing')
      .flatMap(check => check.sectionName ? [check.sectionName] : []);
    const message = missing.length ? t('ontology.operation.required_sections_missing', { sections: [...new Set(missing)].join('、') })
      : decision.checks.some(check => check.status === 'blocked' && check.reasonCode === 'operation_adapter_missing')
        ? t('ontology.operation.adapter_missing')
      : t('ontology.operation.conditions_unresolved');
    return { content: errText('E_ONTOLOGY_OPERATION_PRECONDITION', message), isError: true };
  } catch {
    log.warn('markdown operation preflight unavailable', { operation, user_id: maskId(opts.userId) });
    return { content: errText('E_ONTOLOGY_OPERATION_PRECONDITION_UNAVAILABLE', t('ontology.operation.preflight_unavailable')), isError: true };
  }
}

function markdownWriteSnapshot(absPath: string): string {
  try {
    const entry = fs.lstatSync(absPath, { bigint: true });
    const target = entry.isSymbolicLink() ? fs.statSync(absPath, { bigint: true }) : entry;
    return [entry.dev, entry.ino, entry.size, entry.mtimeNs, entry.ctimeNs,
      target.dev, target.ino, target.size, target.mtimeNs, target.ctimeNs].join(':');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
    throw error;
  }
}

function markdownAccessSnapshot(opts: LocalToolsOpts, absPath: string): string {
  return JSON.stringify({ mode: getLocalExecMode(), path: canonicalizePath(absPath),
    roots: allowedRootsFor(opts).map(root => canonicalizePath(root)) });
}

function markdownAccessChanged(opts: LocalToolsOpts, absPath: string, expected: string): ToolResult | undefined {
  const scopeError = guardEditPath(opts, absPath);
  if (scopeError) return { content: scopeError, isError: true };
  if (markdownAccessSnapshot(opts, absPath) !== expected) {
    return { content: errText('E_STALE', 'The path or local access settings changed during the rule check; retry using the current scope.'), isError: true };
  }
  return undefined;
}

function permissionWaitProgress(ctx: ToolContext | undefined, operation: string): (elapsedMs: number) => void {
  return (elapsedMs: number) => {
    ctx?.emitProgress?.({
      phase: 'permission',
      message: `Waiting for user approval for ${operation}`,
      data: {
        heartbeat: true,
        userAction: true,
        elapsedMs,
        timeoutMs: elapsedMs + 60_000,
      },
    });
  };
}

function bashMsg(key: string, vars?: Record<string, string | number>): string {
  return t(`bash.error.${key}`, vars);
}

function translateFixedBashError(result: ToolResult): ToolResult {
  const content = result.content || '';
  if (!content) return result;

  let m = /^Command timed out after (\d+)ms$/.exec(content);
  if (m) return { ...result, content: bashMsg('timeout', { ms: m[1] }) };

  m = /^Exit code: (.+)$/.exec(content);
  if (m) return { ...result, content: bashMsg('exit_code', { code: m[1] }) };

  m = /^Failed to start background command: (.+)$/.exec(content);
  if (m) return { ...result, content: bashMsg('background_start_failed', { error: m[1] }) };

  m = /^Command blocked by sandbox policy: (.+)$/.exec(content);
  if (m) return { ...result, content: bashMsg('blocked', { reason: m[1] }) };

  return result;
}

const BASH_PRODUCED_SCAN_LIMIT = 5000;
// 产出检测（bash 前后快照 diff）跳过的目录。工作区可能是用户自己的代码仓库
// （空间绑定本地项目目录 / 会话绑定 coding_project_dir），所以名单按"仓库垃圾
// 目录 + 构建产物目录"两类收集：前者是依赖/缓存，后者是编译输出——跑一次
// `npm run build` / `cargo build` 会把成千上万个生成文件算成"AI 产出"，
// 把产物列表冲垮。源码目录（src/lib/app/bin…）一律不跳。
const BASH_PRODUCED_SKIP_DIRS = new Set([
  '.cache',
  '.cogseed-scratch',
  '.git',
  '.gradle',
  '.hg',
  '.idea',
  '.mypy_cache',
  '.next',
  '.nuxt',
  '.output',
  '.parcel-cache',
  '.pytest_cache',
  '.ruff_cache',
  '.svn',
  '.turbo',
  '.venv',
  '.vs',
  '.vscode',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'Pods',
  'target',
  'vendor',
  'venv',
]);
const BASH_PRODUCED_SKIP_FILES = new Set([
  '.DS_Store',
  '.cogseed-output-manifest',
]);
const BASH_OUTPUT_MANIFEST_NAME = '.cogseed-output-manifest';
const BASH_OUTPUT_MANIFEST_MAX_BYTES = 256 * 1024;
const BASH_OUTPUT_MANIFEST_MAX_FILES = 500;

type BashFileSnapshotEntry = { mtimeMs: number; size: number };
type BashFileSnapshot = Map<string, BashFileSnapshotEntry>;

function shouldSkipBashProducedDir(name: string): boolean {
  return BASH_PRODUCED_SKIP_DIRS.has(name);
}

function shouldSkipBashProducedFile(name: string): boolean {
  return BASH_PRODUCED_SKIP_FILES.has(name);
}

function collectBashFileSnapshot(root: string): BashFileSnapshot {
  const out: BashFileSnapshot = new Map();
  const absRoot = path.resolve(root);
  const visit = (dir: string) => {
    if (out.size >= BASH_PRODUCED_SCAN_LIMIT) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { return; }
    for (const ent of entries) {
      if (out.size >= BASH_PRODUCED_SCAN_LIMIT) return;
      const name = ent.name;
      if (ent.isDirectory()) {
        if (!shouldSkipBashProducedDir(name)) visit(path.join(dir, name));
        continue;
      }
      if (!ent.isFile() || shouldSkipBashProducedFile(name)) continue;
      const abs = path.join(dir, name);
      let st: fs.Stats;
      try { st = fs.statSync(abs); }
      catch { continue; }
      if (!st.isFile()) continue;
      out.set(path.resolve(abs), { mtimeMs: st.mtimeMs, size: st.size });
    }
  };
  visit(absRoot);
  return out;
}

function _bashShellWords(command: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const push = () => {
    if (cur) out.push(cur);
    cur = '';
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (escaped) {
      cur += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      push();
      out.push(';');
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    if (ch === '&' || ch === '|' || ch === ';') {
      push();
      if ((ch === '&' || ch === '|') && command[i + 1] === ch) {
        out.push(ch + ch);
        i += 1;
      } else {
        out.push(ch);
      }
      continue;
    }
    cur += ch;
  }
  push();
  return out;
}

function _isShellBoundaryToken(token: string): boolean {
  return token === '&&' || token === '||' || token === ';' || token === '|';
}

function _cloneOptionConsumesValue(token: string): boolean {
  return [
    '-b', '--branch',
    '-c', '--config',
    '-j', '--jobs',
    '-o', '--origin',
    '--depth',
    '--reference',
    '--reference-if-able',
    '--separate-git-dir',
    '--shallow-exclude',
    '--shallow-since',
    '--template',
  ].includes(token);
}

function _cloneOperands(tokens: string[], start: number): string[] {
  const operands: string[] = [];
  for (let i = start; i < tokens.length; i++) {
    const token = tokens[i];
    if (_isShellBoundaryToken(token) || token === '--') break;
    if (token.startsWith('-')) {
      if (!token.includes('=') && _cloneOptionConsumesValue(token)) i += 1;
      continue;
    }
    operands.push(token);
    if (operands.length >= 2) break;
  }
  return operands;
}

function _repoDefaultDir(repo: string): string {
  const raw = String(repo || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
  const tail = raw.split(/[/:]/).filter(Boolean).pop() || '';
  return tail.replace(/\.git$/i, '') || 'repo';
}

function _sameOrInside(parent: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(candidate));
  return rel === '' || (!!rel && !rel.startsWith('..') && !path.isAbsolute(rel));
}

function _uniqueResolvedRoots(input: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of input) {
    if (!root) continue;
    const abs = path.resolve(root);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function protectedWriteRootsFor(opts: LocalToolsOpts): string[] {
  const roots: string[] = [];
  if (opts.userId) {
    roots.push(
      userMarketplaceAgentsDir(opts.userId),
      userMarketplaceSkillsDir(opts.userId),
      userSystemSkillsDir(opts.userId),
    );
  }
  if (opts.readOnlyExtraRoots?.length) roots.push(...opts.readOnlyExtraRoots);
  return _uniqueResolvedRoots(roots);
}

function protectedRootForPath(opts: LocalToolsOpts, abs: string): string | null {
  const candidate = path.resolve(abs);
  for (const root of protectedWriteRootsFor(opts)) {
    if (_sameOrInside(root, candidate)) return root;
  }
  return null;
}

function protectedRootMentionedByCommand(opts: LocalToolsOpts, command: string): string | null {
  if (!command) return null;
  const normalized = command.replace(/\\([\\ "'$`])/g, '$1').replace(/\\/g, '/');
  for (const root of protectedWriteRootsFor(opts)) {
    const resolved = path.resolve(root).replace(/\\/g, '/');
    if (normalized.includes(resolved)) return root;
  }
  return null;
}

function protectedWriteError(abs: string, root: string): string {
  return errText(
    'E_PROTECTED_PATH_READ_ONLY',
    `path is inside a protected read-only application resource root and cannot be modified by local tools: ${abs} (root: ${root}). Use the agent/skill edit or fork flow instead.`,
  );
}

function _addDownloadDir(out: string[], root: string, target: string): void {
  if (!target || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return;
  const abs = path.resolve(root, target);
  if (_sameOrInside(root, abs)) out.push(abs);
}

function _addDownloadFile(out: Set<string>, root: string, target: string): void {
  if (!target || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return;
  const abs = path.resolve(root, target);
  if (_sameOrInside(root, abs)) out.add(abs);
}

function _downloadNameFromUrl(raw: string): string {
  try {
    const u = new URL(raw);
    const tail = u.pathname.split('/').filter(Boolean).pop() || '';
    return tail || 'index.html';
  } catch {
    const clean = String(raw || '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    return clean.split('/').filter(Boolean).pop() || 'index.html';
  }
}

function _buildExternalDownloadSkipper(command: string, root: string): (absPath: string) => boolean {
  const tokens = _bashShellWords(command);
  const skipDirs: string[] = [];
  const skipFiles = new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const a = tokens[i];
    const b = tokens[i + 1];
    const c = tokens[i + 2];
    if (a === 'git' && b === 'clone') {
      const operands = _cloneOperands(tokens, i + 2);
      if (operands[0]) _addDownloadDir(skipDirs, root, operands[1] || _repoDefaultDir(operands[0]));
    } else if (a === 'gh' && b === 'repo' && c === 'clone') {
      const operands = _cloneOperands(tokens, i + 3);
      if (operands[0]) _addDownloadDir(skipDirs, root, operands[1] || _repoDefaultDir(operands[0]));
    } else if (a === 'curl') {
      let output = '';
      let remoteName = false;
      let url = '';
      for (let j = i + 1; j < tokens.length && !_isShellBoundaryToken(tokens[j]); j++) {
        const token = tokens[j];
        if (token === '-o' || token === '--output') output = tokens[++j] || '';
        else if (token.startsWith('--output=')) output = token.slice('--output='.length);
        else if (token === '-O' || token === '--remote-name') remoteName = true;
        else if (/^https?:\/\//i.test(token)) url = token;
      }
      if (output) _addDownloadFile(skipFiles, root, output);
      else if (remoteName && url) _addDownloadFile(skipFiles, root, _downloadNameFromUrl(url));
    } else if (a === 'wget') {
      let output = '';
      let url = '';
      for (let j = i + 1; j < tokens.length && !_isShellBoundaryToken(tokens[j]); j++) {
        const token = tokens[j];
        if (token === '-O' || token === '--output-document') output = tokens[++j] || '';
        else if (token.startsWith('--output-document=')) output = token.slice('--output-document='.length);
        else if (/^https?:\/\//i.test(token)) url = token;
      }
      if (output) _addDownloadFile(skipFiles, root, output);
      else if (url) _addDownloadFile(skipFiles, root, _downloadNameFromUrl(url));
    }
  }

  return (absPath: string) => {
    const abs = path.resolve(absPath);
    if (skipFiles.has(abs)) return true;
    return skipDirs.some((dir) => _sameOrInside(dir, abs));
  };
}

async function emitBashProducedFiles(
  opts: LocalToolsOpts,
  before: BashFileSnapshot,
  root: string,
  command: string,
  manifestedPaths: readonly string[] = [],
): Promise<void> {
  if (!opts.onFileWritten) return;
  const after = collectBashFileSnapshot(root);
  const isExternalDownload = _buildExternalDownloadSkipper(command, root);
  const discovered = new Set<string>(manifestedPaths);
  for (const [abs, next] of after) {
    const prev = before.get(abs);
    if (prev && prev.mtimeMs === next.mtimeMs && prev.size === next.size) continue;
    if (isExternalDownload(abs)) continue;
    discovered.add(abs);
  }
  for (const abs of discovered) {
    try { await opts.onFileWritten(abs); }
    catch (err) { log.warn('onFileWritten callback failed', { path: logPathRef(abs), error: logErrorRef(err) }); }
  }
}

function readBashOutputManifest(manifestPath: string, root: string): string[] {
  let st: fs.Stats;
  try { st = fs.statSync(manifestPath); }
  catch { return []; }
  if (!st.isFile() || st.size <= 0 || st.size > BASH_OUTPUT_MANIFEST_MAX_BYTES) return [];

  let body = '';
  try { body = fs.readFileSync(manifestPath, 'utf8'); }
  catch { return []; }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawLine of body.split(/\r?\n/)) {
    if (out.length >= BASH_OUTPUT_MANIFEST_MAX_FILES) break;
    let declared = rawLine.trim();
    if (!declared) continue;
    if (declared.startsWith('"')) {
      try {
        const parsed = JSON.parse(declared);
        if (typeof parsed === 'string') declared = parsed;
      } catch { continue; }
    }
    const abs = path.isAbsolute(declared) ? path.normalize(declared) : path.resolve(root, declared);
    if (!_sameOrInside(root, abs) || seen.has(abs)) continue;
    try {
      const fileStat = fs.lstatSync(abs);
      if (!fileStat.isFile() || fileStat.isSymbolicLink()) continue;
    } catch { continue; }
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

function withBashOutputEnv(ctx: ToolContext, outputDir: string, manifestPath: string): () => void {
  const original = ctx.state.sandboxEnv as Record<string, string> | undefined;
  ctx.state.sandboxEnv = {
    ...(original ?? {}),
    COGSEED_OUTPUT_DIR: outputDir,
    COGSEED_OUTPUT_MANIFEST: manifestPath,
  };
  return () => {
    if (original) ctx.state.sandboxEnv = original;
    else delete ctx.state.sandboxEnv;
  };
}

function withBashWritableRoots(ctx: ToolContext, roots: string[]): () => void {
  const original = ctx.state.sandboxAllowedDirs;
  ctx.state.sandboxAllowedDirs = roots;
  return () => {
    if (original !== undefined) ctx.state.sandboxAllowedDirs = original;
    else delete ctx.state.sandboxAllowedDirs;
  };
}

/**
 * Opt exactly one bash call of a confirmed trusted reception turn into the
 * deny-default macOS reception profile. The marker is derived here from
 * `receptionRoot` (never from ambient env), so ordinary local turns keep the
 * existing allow-default + deny-write behavior byte for byte. The executor
 * still re-proves the root and fails closed on its own; this only opts in.
 */
function withBashReceptionSandboxEnv(ctx: ToolContext, opts: LocalToolsOpts): () => void {
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind !== 'root') return () => {};
  const original = ctx.state.sandboxEnv as Record<string, string> | undefined;
  ctx.state.sandboxEnv = {
    ...(original ?? {}),
    [STRICT_SANDBOX_ENV.mode]: '1',
    [STRICT_SANDBOX_ENV.root]: reception.root,
    [STRICT_SANDBOX_ENV.scratch]: path.join(reception.root, STRICT_SANDBOX_SCRATCH_DIRNAME),
  };
  return () => {
    if (original) ctx.state.sandboxEnv = original;
    else delete ctx.state.sandboxEnv;
  };
}

type CogSeedCliInvocation = {
  script: 'run-skill.cjs' | 'cogseed-pkg.cjs';
  nodePath: string;
  scriptPath: string;
  args: string[];
  stdin?: string;
};

const COGSEED_DIRECT_CLI_SCRIPTS = new Set(['run-skill.cjs', 'cogseed-pkg.cjs']);
const COGSEED_DIRECT_OUTPUT_LIMIT = 1024 * 1024;

function splitTrailingHeredoc(command: string): { command: string; stdin: string } | null {
  const open = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?\s*\r?\n/.exec(command);
  if (!open) return null;
  const marker = open[1];
  const bodyAndEnd = command.slice(open.index + open[0].length);
  const endRe = new RegExp(`\\r?\\n${marker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[ \\t]*(?:\\r?\\n)?$`);
  const end = endRe.exec(bodyAndEnd);
  if (!end) return null;
  return {
    command: command.slice(0, open.index).trimEnd(),
    stdin: bodyAndEnd.slice(0, end.index),
  };
}

function hasUnquotedShellControlSyntax(input: string): boolean {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') {
        quote = null;
        continue;
      }
      if (ch === '\\' && i + 1 < input.length) i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      i++;
      continue;
    }
    if (ch === '\n' || ch === '\r' || ch === ';' || ch === '|' || ch === '&' || ch === '<' || ch === '>') {
      return true;
    }
  }
  return false;
}

function shellWords(input: string): string[] | null {
  const words: string[] = [];
  let cur = '';
  let quote: "'" | '"' | null = null;
  let hasCur = false;
  const push = () => {
    if (!hasCur) return;
    words.push(cur);
    cur = '';
    hasCur = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      else { cur += ch; hasCur = true; }
      continue;
    }
    if (quote === '"') {
      if (ch === '"') { quote = null; continue; }
      if (ch === '\\' && i + 1 < input.length) {
        cur += input[++i];
      } else {
        cur += ch;
      }
      hasCur = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCur = true;
      continue;
    }
    if (ch === '\\' && i + 1 < input.length) {
      cur += input[++i];
      hasCur = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      continue;
    }
    cur += ch;
    hasCur = true;
  }
  if (quote) return null;
  push();
  return words;
}

function shellEnvValue(env: Record<string, string>, name: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const key = Object.keys(env).find((candidate) => candidate.toLowerCase() === name.toLowerCase());
  return key === undefined ? undefined : env[key];
}

function replaceKnownShellEnvTokens(
  raw: string,
  env: Record<string, string>,
  onUnknown?: (token: string) => void,
): string {
  const replace = (token: string, name: string): string => {
    const value = shellEnvValue(env, name);
    if (value !== undefined) return value;
    onUnknown?.(token);
    return token;
  };
  return raw
    // PowerShell environment-variable forms must run before the generic
    // `$NAME` replacement, otherwise `$env:NAME` is misread as an unknown
    // variable named `env` and the path guard rejects a documented command.
    .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/gi, (token, name) => replace(token, name))
    .replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (token, name) => replace(token, name))
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (token, name) => replace(token, name))
    .replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (token, name) => replace(token, name))
    // Explicit `cmd /c` commands use `%NAME%` even though PowerShell is the
    // default Windows host shell.
    .replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (token, name) => replace(token, name));
}

function expandCogSeedEnvToken(token: string, env: Record<string, string>): string {
  const known = {
    COGSEED_NODE: shellEnvValue(env, 'COGSEED_NODE') || '',
    COGSEED_PC_DIR: shellEnvValue(env, 'COGSEED_PC_DIR') || '',
  };
  return replaceKnownShellEnvTokens(token, known);
}

function sameResolvedPath(a: string, b: string): boolean {
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32'
    ? ra.toLowerCase() === rb.toLowerCase()
    : ra === rb;
}

function parseCogSeedCliInvocation(
  input: Record<string, unknown>,
  ctx: ToolContext,
): CogSeedCliInvocation | null {
  if (input.run_in_background === true) return null;
  const rawCommand = String(input.command ?? '');
  const heredoc = splitTrailingHeredoc(rawCommand);
  // A PowerShell executable path needs the call operator (`&`). Standard
  // CogSeed CLI invocations are executed directly by the host, so accept that
  // prefix and keep the same cross-platform fast/safe path.
  const command = (heredoc?.command ?? rawCommand).replace(/^\s*&\s+/, '');
  if (hasUnquotedShellControlSyntax(command)) return null;
  const words = shellWords(command);
  if (!words || words.length < 2) return null;

  const sandboxEnv = (ctx.state.sandboxEnv ?? {}) as Record<string, string>;
  const nodePath = sandboxEnv.COGSEED_NODE;
  const pcDir = sandboxEnv.COGSEED_PC_DIR;
  if (!nodePath || !pcDir) return null;

  const resolvedNode = expandCogSeedEnvToken(words[0], sandboxEnv);
  if (!sameResolvedPath(resolvedNode, nodePath)) return null;

  const scriptPath = expandCogSeedEnvToken(words[1], sandboxEnv);
  const script = path.basename(scriptPath) as CogSeedCliInvocation['script'];
  if (!COGSEED_DIRECT_CLI_SCRIPTS.has(script)) return null;
  if (!sameResolvedPath(scriptPath, path.join(pcDir, 'bin', script))) return null;

  return {
    script,
    nodePath,
    scriptPath: path.resolve(scriptPath),
    args: words.slice(2),
    ...(heredoc ? { stdin: heredoc.stdin } : {}),
  };
}

/** Minimum interval between forwarded script progress events; the 60s
 *  heartbeat still carries the latest one in between. */
const SCRIPT_PROGRESS_FORWARD_MIN_MS = 5_000;

/**
 * Incremental scanner for the skill-script progress protocol: scripts (video
 * skills et al) write `{"type":"progress",...}` JSONL to stderr. feed() returns
 * the parsed payloads of any complete progress lines in the chunk; other
 * stderr content is ignored.
 */
export function createScriptProgressScanner(): { feed(chunk: string): Array<Record<string, unknown>> } {
  let buf = '';
  return {
    feed(chunk: string) {
      buf += chunk;
      const events: Array<Record<string, unknown>> = [];
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{') || !line.includes('"progress"')) continue;
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          if (parsed && parsed.type === 'progress') events.push(parsed);
        } catch { /* not a progress line */ }
      }
      // A stream that never emits a newline must not grow the buffer forever.
      if (buf.length > 64 * 1024) buf = buf.slice(-8 * 1024);
      return events;
    },
  };
}

/** One-line human summary of a script progress payload for the tool progress UI. */
export function formatScriptProgress(p: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' && v ? v : '');
  if (s(p.message)) return s(p.message);
  const parts = [s(p.source), s(p.op), s(p.phase), s(p.status)].filter((v, i, a) => v && a.indexOf(v) === i);
  const pct = typeof p.percent === 'number' && Number.isFinite(p.percent) ? ` ${Math.round(p.percent as number)}%` : '';
  const t = typeof p.out_time_sec === 'number' && Number.isFinite(p.out_time_sec) ? ` t=${Math.round(p.out_time_sec as number)}s` : '';
  const elapsed = typeof p.elapsed_sec === 'number' && Number.isFinite(p.elapsed_sec) ? ` (${Math.round(p.elapsed_sec as number)}s elapsed)` : '';
  return parts.length ? `${parts.join(' ')}${pct}${t}${elapsed}` : 'script progress';
}

async function executeDirectCogSeedCli(
  invocation: CogSeedCliInvocation,
  input: Record<string, unknown>,
  ctx: ToolContext,
  workingDir: string,
): Promise<ToolResult> {
  const timeoutMs = normalizeBashTimeoutMs(input.timeoutMs);
  const sandboxEnv = (ctx.state.sandboxEnv ?? {}) as Record<string, string>;
  const env = buildSandboxEnv(sandboxEnv);

  return await new Promise<ToolResult>((resolve) => {
    const spoolDir = typeof ctx.state.toolResultSpoolDir === 'string'
      ? ctx.state.toolResultSpoolDir
      : undefined;
    const stdoutCapture = spoolDir
      ? new ProcessOutputCapture({
        spoolDir,
        prefix: 'cogseed-cli-stdout',
        memoryBytes: COGSEED_DIRECT_OUTPUT_LIMIT,
      })
      : null;
    const stderrCapture = spoolDir
      ? new ProcessOutputCapture({
        spoolDir,
        prefix: 'cogseed-cli-stderr',
        memoryBytes: COGSEED_DIRECT_OUTPUT_LIMIT,
      })
      : null;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let totalBytes = 0;
    let timedOut = false;
    let outputLimitExceeded = false;
    let truncatedKind: 'stdout' | 'stderr' | null = null;
    let settled = false;
    let killed = false;
    const startedAt = Date.now();
    let heartbeat: NodeJS.Timeout | null = null;
    let settleTimer: NodeJS.Timeout | null = null;
    let abortListener: (() => void) | null = null;

    const child = spawn(invocation.nodePath, [invocation.scriptPath, ...invocation.args], {
      cwd: workingDir,
      env,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    const finish = (result: ToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (heartbeat) clearInterval(heartbeat);
      if (settleTimer) clearTimeout(settleTimer);
      if (ctx.signal && abortListener) ctx.signal.removeEventListener('abort', abortListener);
      resolve(result);
    };

    const finishFromChunks = (code: number | null) => {
      if (settled) return;
      let stdout: string;
      let stderr: string;
      let capturedStdout: CapturedProcessOutput | null = null;
      let capturedStderr: CapturedProcessOutput | null = null;
      if (stdoutCapture && stderrCapture) {
        const decode = (bytes: Buffer) => decodeProcessOutput(bytes, process.platform, env);
        capturedStdout = stdoutCapture.finish({
          decode,
          normalizeSpoolToUtf8: process.platform === 'win32',
        });
        capturedStderr = stderrCapture.finish({
          decode,
          normalizeSpoolToUtf8: process.platform === 'win32',
        });
        stdout = capturedStdout.text;
        stderr = capturedStderr.text;
      } else {
        stdout = decodeProcessOutput(Buffer.concat(stdoutChunks), process.platform, env);
        stderr = decodeProcessOutput(Buffer.concat(stderrChunks), process.platform, env);
        if (outputLimitExceeded) {
          if (truncatedKind === 'stdout') stdout += '\n... [output truncated by sandbox]';
          else stderr += '\n... [output truncated by sandbox]';
        }
      }
      const discardCaptured = () => {
        discardStreamedToolOutput(capturedStdout?.streamedOutput);
        discardStreamedToolOutput(capturedStderr?.streamedOutput);
      };
      if (timedOut) {
        discardCaptured();
        finish({ content: bashMsg('timeout', { ms: timeoutMs }), isError: true });
        return;
      }
      if (outputLimitExceeded) {
        const useStderr = truncatedKind === 'stderr';
        const selected = useStderr ? capturedStderr : capturedStdout;
        discardStreamedToolOutput(useStderr
          ? capturedStdout?.streamedOutput
          : capturedStderr?.streamedOutput);
        finish({
          content: useStderr ? stderr : stdout,
          ...(selected?.streamedOutput ? { streamedOutput: selected.streamedOutput } : {}),
          // Truncation alone is not a failure: the command ran to completion and
          // its exit code is the verdict. Only a real non-zero exit stays an error.
          isError: (code ?? 1) !== 0,
        });
        return;
      }
      if (code !== 0) {
        const useStderr = (capturedStderr?.bytes ?? Buffer.byteLength(stderr)) > 0;
        const selected = useStderr ? capturedStderr : capturedStdout;
        discardStreamedToolOutput(useStderr
          ? capturedStdout?.streamedOutput
          : capturedStderr?.streamedOutput);
        finish({
          content: (useStderr ? stderr : stdout) || bashMsg('exit_code', { code: code ?? 'null' }),
          ...(selected?.streamedOutput ? { streamedOutput: selected.streamedOutput } : {}),
          isError: true,
        });
        return;
      }
      discardStreamedToolOutput(capturedStderr?.streamedOutput);
      finish({
        content: stdout,
        ...(capturedStdout?.streamedOutput
          ? { streamedOutput: capturedStdout.streamedOutput }
          : {}),
      });
    };

    const killChild = () => {
      if (killed) return;
      killed = true;
      killProcessTree(child, 'SIGTERM');
      const killTimer = setTimeout(() => killProcessTree(child, 'SIGKILL'), 5000);
      if (typeof killTimer.unref === 'function') killTimer.unref();
      settleTimer = setTimeout(() => finishFromChunks(null), 6000);
      if (typeof settleTimer.unref === 'function') settleTimer.unref();
    };

    const append = (kind: 'stdout' | 'stderr', data: Buffer) => {
      if (outputLimitExceeded) return;
      const capture = kind === 'stdout' ? stdoutCapture : stderrCapture;
      if (capture) {
        if (!capture.append(data)) {
          outputLimitExceeded = true;
          truncatedKind = kind;
          killChild();
        }
        return;
      }
      totalBytes += data.length;
      if (totalBytes > COGSEED_DIRECT_OUTPUT_LIMIT) {
        // No spool directory, so this 1 MiB buffer is all we can keep. Stop
        // buffering but do NOT kill: a legitimately verbose command (a build
        // log, a big diff) used to be aborted mid-flight and reported as an
        // error even though it was working. Draining the pipe keeps the writer
        // unblocked and the command finishes with its real exit code; the
        // result carries the truncation marker instead.
        outputLimitExceeded = true;
        truncatedKind = kind;
        const allowed = Math.max(0, data.length - (totalBytes - COGSEED_DIRECT_OUTPUT_LIMIT));
        if (allowed > 0) {
          (kind === 'stdout' ? stdoutChunks : stderrChunks).push(data.subarray(0, allowed));
        }
        return;
      }
      (kind === 'stdout' ? stdoutChunks : stderrChunks).push(data);
    };

    child.stdout.on('data', (data: Buffer) => append('stdout', data));
    const progressScanner = createScriptProgressScanner();
    let lastScriptProgress: Record<string, unknown> | null = null;
    let lastProgressForwardAt = 0;
    child.stderr.on('data', (data: Buffer) => {
      append('stderr', data);
      if (!ctx.emitProgress) return;
      for (const ev of progressScanner.feed(data.toString('utf8'))) {
        lastScriptProgress = ev;
        const now = Date.now();
        if (now - lastProgressForwardAt < SCRIPT_PROGRESS_FORWARD_MIN_MS) continue;
        lastProgressForwardAt = now;
        ctx.emitProgress({
          phase: 'running',
          message: formatScriptProgress(ev),
          data: { script_progress: ev },
        });
      }
    });

    const timeout = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);
    if (typeof timeout.unref === 'function') timeout.unref();

    if (ctx.signal) {
      abortListener = () => killChild();
      if (ctx.signal.aborted) abortListener();
      else ctx.signal.addEventListener('abort', abortListener, { once: true });
    }

    if (ctx.emitProgress) {
      heartbeat = setInterval(() => {
        const elapsedMs = Date.now() - startedAt;
        const scriptNote = lastScriptProgress ? `; last: ${formatScriptProgress(lastScriptProgress)}` : '';
        ctx.emitProgress?.({
          phase: 'running',
          message: `Command still running (${formatBashDuration(elapsedMs)} elapsed; timeout ${formatBashDuration(timeoutMs)})${scriptNote}`,
          data: {
            elapsedMs,
            timeoutMs,
            heartbeat: true,
            ...(lastScriptProgress ? { script_progress: lastScriptProgress } : {}),
          },
        });
      }, BASH_PROGRESS_INTERVAL_MS);
      if (typeof heartbeat.unref === 'function') heartbeat.unref();
    }

    child.on('error', (err) => {
      stdoutCapture?.discard();
      stderrCapture?.discard();
      finish({ content: bashMsg('start_failed', { command: invocation.script, error: err.message }), isError: true });
    });
    child.on('close', (code) => {
      finishFromChunks(code);
    });

    // A child that exits before consuming stdin makes the socket write fail with
    // EPIPE (observed in the full suite as an unhandled stream error). That is
    // not a tool failure we can act on — the `error`/`close` handlers above own
    // the result — so the stdin stream must absorb it instead of escaping.
    child.stdin.on('error', () => {});
    child.stdin.end(invocation.stdin ?? '');
  });
}

function formatBashDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return `${ms}ms`;
  if (ms >= 60_000) return `${Math.max(1, Math.round(ms / 60_000))}m`;
  if (ms >= 1_000) return `${Math.max(1, Math.round(ms / 1_000))}s`;
  return `${Math.round(ms)}ms`;
}

async function executeCoreBashWithOutputTracking(
  opts: LocalToolsOpts,
  input: Record<string, unknown>,
  ctx: ToolContext,
  workingDir: string,
): Promise<ToolResult> {
  const outputDir = workingDir;
  const command = String(input.command ?? '');
  const manifestPath = path.join(outputDir, BASH_OUTPUT_MANIFEST_NAME);
  try { fs.rmSync(manifestPath, { force: true }); } catch { /* best-effort stale cleanup */ }
  const before = opts.onFileWritten ? collectBashFileSnapshot(outputDir) : new Map<string, BashFileSnapshotEntry>();
  const restoreEnv = withBashOutputEnv(ctx, outputDir, manifestPath);
  const restoreWritableRoots = withBashWritableRoots(ctx, bashWritableRootsFor(opts, workingDir));
  const restoreStrictSandbox = withBashReceptionSandboxEnv(ctx, opts);

  // Create execution record
  const intent = commandIntent.extractIntent(command);
  const executionId = executionLog.generateExecutionId();
  const record: executionLog.ExecutionRecord = {
    id: executionId,
    intent: intent.intent,
    why: intent.why,
    resources: intent.resources,
    risk: intent.risk,
    status: 'running',
    startTime: Date.now(),
    rawCommand: command,
  };
  executionLog.appendRecord(record);

  // Broadcast execution started event to renderer
  try {
    const ipc = require('../../ipc') as { broadcastToRenderer?: (channel: string, payload: unknown) => void };
    if (ipc.broadcastToRenderer) {
      ipc.broadcastToRenderer('execution:started', record);
    }
  } catch { /* IPC not available */ }

  try {
    // A trusted reception turn must go through the scoped SandboxExecutor:
    // the direct run-skill.cjs / cogseed-pkg.cjs fast path would execute a
    // skill script outside the per-command shell approval and path ceiling.
    const receptionActive = resolveReceptionRoot(opts.receptionRoot).kind !== 'absent';
    const direct = receptionActive ? null : parseCogSeedCliInvocation(input, ctx);
    const writeSandboxActive = ((process.platform === 'darwin' && fs.existsSync('/usr/bin/sandbox-exec'))
      || (process.platform === 'win32' && windowsStrongSandboxAvailable()))
      && Array.isArray(ctx.state.sandboxAllowedDirs)
      && ctx.state.sandboxAllowedDirs.length > 0;
    const denied = await opts.beforeUnverifiedAction?.('bash', input);
    const cancelled = ctx.signal?.aborted
      ? { content: errText('E_ACTION_APPROVAL_CANCELLED', 'The shell action was cancelled before execution.'), isError: true }
      : undefined;
    const result = denied || cancelled || (direct && !writeSandboxActive
      ? await executeDirectCogSeedCli(direct, input, ctx, workingDir)
      : await coreBashTool.execute(input, ctx));

    // Update execution record with result
    const updates: Partial<executionLog.ExecutionRecord> = {
      status: result.isError ? 'failed' : 'success',
      endTime: Date.now(),
      output: String(result.content || '').slice(0, 10000), // Cap output size
    };
    if (result.isError) {
      updates.errorMessage = String(result.content || '');
    }
    executionLog.updateRecord(executionId, updates);

    // Broadcast execution completed event
    try {
      const ipc = require('../../ipc') as { broadcastToRenderer?: (channel: string, payload: unknown) => void };
      if (ipc.broadcastToRenderer) {
        ipc.broadcastToRenderer('execution:completed', { id: executionId, ...updates });
      }
    } catch { /* IPC not available */ }

    if (!result.isError) {
      const manifestedPaths = readBashOutputManifest(manifestPath, outputDir);
      await emitBashProducedFiles(opts, before, outputDir, command, manifestedPaths);
    }
    return translateFixedBashError(result);
  } catch (err) {
    // Update execution record with error
    executionLog.updateRecord(executionId, {
      status: 'failed',
      endTime: Date.now(),
      errorMessage: err instanceof Error ? err.message : String(err),
    });

    // Broadcast execution failed event
    try {
      const ipc = require('../../ipc') as { broadcastToRenderer?: (channel: string, payload: unknown) => void };
      if (ipc.broadcastToRenderer) {
        ipc.broadcastToRenderer('execution:completed', {
          id: executionId,
          status: 'failed',
          endTime: Date.now(),
          errorMessage: err instanceof Error ? err.message : String(err),
        });
      }
    } catch { /* IPC not available */ }

    throw err;
  } finally {
    try { fs.rmSync(manifestPath, { force: true }); } catch { /* best-effort */ }
    restoreStrictSandbox();
    restoreWritableRoots();
    restoreEnv();
  }
}

/** Assemble the workspace-scoped writable roots for the current (uid, cid).
 *  The global access mode may allow paths outside these roots, but these
 *  roots remain the default safe scope and the macOS write sandbox scope for
 *  `workspace_approval`.
 *  A trusted reception turn replaces this union with the single confirmed
 *  `receptionRoot`; workspace / attachment / extra roots are not added. */
function allowedRootsFor(opts: LocalToolsOpts): string[] {
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'root') return [reception.root];
  if (reception.kind === 'unavailable') return [];
  const roots: string[] = [];
  if (opts.userId) {
    try {
      const ws = getWorkspacePath(opts.userId, opts.projectId);
      if (ws) roots.push(ws);
    } catch (err) { log.warn('edit_file resolve workspace failed', { user_id: maskId(opts.userId), project_id: maskId(opts.projectId), error: logErrorRef(err) }); }
    if (opts.cid) {
      try { roots.push(chatAttachmentDirForConversation(opts.userId, opts.cid)); }
      catch (err) { log.warn('edit_file resolve attachment dir failed', { user_id: maskId(opts.userId), cid: maskId(opts.cid), error: logErrorRef(err) }); }
    }
  }
  if (opts.extraRoots?.length) {
    for (const r of opts.extraRoots) if (r) roots.push(r);
  }
  return roots;
}

function guardEditPath(opts: LocalToolsOpts, abs: string): string | null {
  const protectedRoot = protectedRootForPath(opts, abs);
  if (protectedRoot) return protectedWriteError(abs, protectedRoot);
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'unavailable') return reception.error;
  if (reception.kind === 'root') {
    // The receiver's approval answers "who agreed"; it never widens the root.
    return isPathAllowed(abs, [reception.root]) ? null : receptionScopeError(reception.root, abs);
  }
  const roots = allowedRootsFor(opts);
  if (!roots.length && !localAccessAllowsOutsideWorkspace()) {
    return errText('E_NO_SCOPE', 'no visible roots for this conversation');
  }
  if (roots.length && isPathAllowed(abs, roots)) return null;
  if (!localAccessAllowsOutsideWorkspace()) {
    return errText(
      'E_PATH_OUT_OF_SCOPE',
      `path is outside the current workspace/attachment scope and the current access mode only allows workspace files: ${abs}`,
    );
  }
  return null;
}

async function gateSensitiveLocalPath(
  opts: LocalToolsOpts,
  abs: string,
  operation: string,
  access: 'read' | 'write',
  ctx?: ToolContext,
): Promise<string | null> {
  const result = await gateSensitiveLocalPathDetailed(opts, abs, operation, access, ctx);
  return result.error;
}

async function gateSensitiveLocalPathDetailed(
  opts: LocalToolsOpts,
  abs: string,
  operation: string,
  access: 'read' | 'write',
  ctx?: ToolContext,
): Promise<BashPathGateResult> {
  if (!localAccessRequiresSensitiveApproval()) return { error: null, approvedReasons: [] };
  const canonical = canonicalizePath(abs);
  const reasons = [...sensitivePathReasons(abs, access)];
  if (canonical !== abs) {
    for (const reason of sensitivePathReasons(canonical, access)) {
      if (!reasons.includes(reason)) reasons.push(reason);
    }
  }
  if (!reasons.length) return { error: null, approvedReasons: [] };
  const decision = await requestBashDecision({
    uid: opts.userId ?? '',
    cid: opts.cid ?? '',
    agentId: opts.agentId ?? '',
    agentName: opts.agentName ?? opts.agentId ?? '',
    command: '',
    operation,
    subject: abs,
    reasons,
    ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
    onWaiting: permissionWaitProgress(ctx, operation),
  });
  if (decision !== 'deny') return { error: null, approvedReasons: reasons };
  return {
    error: errText(
      'E_SENSITIVE_PATH_DENIED',
      `the user declined to allow ${operation} on a sensitive path: ${abs}. Do not retry or work around it.`,
    ),
    approvedReasons: [],
  };
}

/** Write-side access gate. Folder grants were removed: paths outside the
 * workspace are controlled only by the global three-mode access setting. */
async function gateEditPath(opts: LocalToolsOpts, abs: string, ctx?: ToolContext): Promise<string | null> {
  const denied = guardEditPath(opts, abs);
  if (denied) return denied;
  return gateSensitiveLocalPath(opts, abs, 'write_file', 'write', ctx);
}

function guardDeletePath(opts: LocalToolsOpts, abs: string): string | null {
  const protectedRoot = protectedRootForPath(opts, abs);
  if (protectedRoot) return protectedWriteError(abs, protectedRoot);
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'unavailable') return reception.error;
  if (reception.kind === 'root') {
    return isPathAllowed(abs, [reception.root]) ? null : receptionScopeError(reception.root, abs);
  }
  const roots = allowedRootsFor(opts);
  if (!roots.length && !localAccessAllowsOutsideWorkspace()) {
    return errText('E_NO_SCOPE', 'no visible roots for this conversation');
  }
  if (roots.length && isPathAllowed(abs, roots)) return null;
  if (!localAccessAllowsOutsideWorkspace()) {
    return errText(
      'E_PATH_OUT_OF_SCOPE',
      `path is outside the current workspace/attachment scope and the current access mode only allows workspace files: ${abs}`,
    );
  }
  return null;
}

function isInWritableWorkspaceScope(opts: LocalToolsOpts, abs: string): boolean {
  const roots = allowedRootsFor(opts);
  return roots.length > 0 && isPathAllowed(abs, roots);
}

function deleteRequiresUserConfirmation(opts: LocalToolsOpts, abs: string): boolean {
  // A trusted reception has no per-action delete approval hook, so even an
  // in-root unlink must go through the local user's confirmation card.
  if (resolveReceptionRoot(opts.receptionRoot).kind !== 'absent') return true;
  return !isInWritableWorkspaceScope(opts, abs) && localAccessRequiresSensitiveApproval();
}

type BashPathToken = { type: 'word' | 'op'; value: string };
type BashPathCandidate = {
  raw: string;
  abs?: string;
  reason: string;
  dynamic?: boolean;
  /** Single-directory filename glob whose concrete matches must also pass
   *  scope + sensitive checks after `abs` (the base dir) passes. */
  globDir?: string;
  globPattern?: string;
};
type BashPathGateResult = { error: string | null; approvedReasons: LocalAccessRiskCategory[] };
type BashFilesystemGuardResult = { result: ToolResult | null; approvedReasons: LocalAccessRiskCategory[] };

const BASH_PATH_SEGMENT_OPS = new Set([';', '&&', '||', '|', '|&', '&']);
const BASH_OUTPUT_REDIR_OPS = new Set(['>', '>>', '>|', '&>', '&>>', '1>', '1>>', '2>', '2>>']);
const BASH_FILE_INPUT_REDIR_OPS = new Set(['<']);
const BASH_NON_FILE_INPUT_REDIR_OPS = new Set(['<<', '<<<']);
const BASH_CONTROL_PREFIX_KEYWORDS = new Set(['do', 'then', 'else', '!']);
const BASH_GUARD_WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'time', 'nice', 'ionice', 'stdbuf', 'setsid']);
const BASH_GUARD_PRIV_ESC = new Set(['sudo', 'doas', 'pkexec']);
const BASH_MUTATE_ALL_OPERANDS = new Set(['rm', 'rmdir', 'unlink', 'shred', 'mkdir', 'touch', 'chmod', 'chown', 'chgrp', 'mv', 'ln']);
const BASH_DEST_LAST_OPERAND = new Set(['cp', 'install', 'rsync']);
const BASH_READ_ALL_OPERANDS = new Set([
  'cat', 'less', 'more', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'ls', 'find',
  'sort', 'uniq', 'cut', 'strings', 'realpath', 'readlink', 'open',
  'get-content', 'get-childitem', 'get-item', 'test-path', 'resolve-path',
]);
const BASH_READ_PATTERN_FIRST_CMDS = new Set(['grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack']);
const BASH_READ_SCRIPT_CMDS = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish',
  'python', 'python3', 'node', 'ruby', 'perl', 'php',
]);
const BASH_PROTECTED_READ_ONLY_CMDS = new Set([
  'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'ls',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'ack', 'find',
  'echo', 'printf', 'pwd', 'dirname', 'basename', 'true', 'false', 'test', '[',
  'get-content', 'get-childitem', 'get-item', 'test-path', 'resolve-path', 'write-output',
]);
const BASH_FIND_MUTATING_ACTIONS = new Set([
  '-delete', '-exec', '-execdir', '-ok', '-okdir', '-fls', '-fprint', '-fprint0', '-fprintf',
]);
// Reception fail-closed gates (see guardBashReceptionUnprovableForm /
// guardBashReceptionBackground). Kept next to the other static bash tables.
const BASH_RECEPTION_CWD_CHANGE_CMDS = new Set(['cd', 'pushd', 'popd']);
const BASH_RECEPTION_SCRIPT_INJECTION_CMDS = new Set(['source', '.', 'eval']);
const BASH_RECEPTION_SHELL_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish']);
const BASH_RECEPTION_BACKGROUND_LAUNCHERS = new Set(['nohup', 'setsid', 'disown', 'coproc']);
const BASH_RECEPTION_RESERVED_WORDS = new Set([
  '(', ')', '{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done',
  'while', 'until', 'for', 'in', 'case', 'esac', 'function', 'select',
]);
/** A reception command word that carries any of these characters is not a
 *  literal program name: it is escaped (`\cd`), expanded (`$C`, `${C}`,
 *  `$(…)`, backticks) or function syntax (`f()`). The static layer cannot
 *  prove which program actually runs, so it refuses instead of guessing. */
const BASH_RECEPTION_UNPROVABLE_COMMAND_WORD_RE = /[\\$`(){}]/;
/** A function definition can start a statement as `f()`, `f ()`,
 *  `function f()` or `function f { … }`. The regexes are anchored to a
 *  statement boundary so `grep function file` and a quoted `'f()'` argument are
 *  not mistaken for a definition. */
const BASH_RECEPTION_FUNCTION_DEF_RE = /(^|[;&|({\n])\s*(?:function\s+)?[A-Za-z_][A-Za-z0-9_]*\s*\(\s*\)/;
const BASH_RECEPTION_FUNCTION_KEYWORD_RE = /(^|[;&|({\n])\s*function\s+[A-Za-z_]/;
/** Command substitution anywhere in the line (`$(…)`, backticks, or process
 *  substitution `<(...)`/`>(...)`) evaluates text the static scanner never
 *  sees, so it is refused on a trusted reception turn. */
const BASH_RECEPTION_COMMAND_SUBSTITUTION_RE = /\$\(|`|[<>]\(/;
const BASH_ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const BASH_GENERIC_FLAGS_WITH_VALUE = new Set([
  '-C', '-D', '-F', '-G', '-I', '-J', '-M', '-O', '-S', '-T', '-b', '-c', '-d', '-e', '-f', '-g', '-m', '-o', '-p', '-r', '-s', '-t', '-u',
  '--backup', '--context', '--group', '--mode', '--owner', '--reference', '--suffix', '--target-directory',
]);
const BASH_GREP_FLAGS_WITH_VALUE = new Set([...BASH_GENERIC_FLAGS_WITH_VALUE, '-e', '-f', '-m', '-A', '-B', '-C', '--regexp', '--file', '--max-count', '--after-context', '--before-context', '--context', '--glob', '-g', '--type', '-t']);
const BASH_AWK_FLAGS_WITH_VALUE = new Set([...BASH_GENERIC_FLAGS_WITH_VALUE, '-f', '-v', '-F']);

function tokenizeBashPathGuard(input: string): BashPathToken[] {
  const toks: BashPathToken[] = [];
  let cur = '';
  let hasCur = false;
  let quote: "'" | '"' | null = null;
  let escaped = false;
  const push = () => {
    if (!hasCur) return;
    toks.push({ type: 'word', value: cur });
    cur = '';
    hasCur = false;
  };

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (escaped) {
      cur += ch;
      hasCur = true;
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      const next = input[i + 1] || '';
      const escapable = quote === "'"
        ? false
        : quote === '"'
          ? ['"', '\\', '$', '`'].includes(next)
          : /[\s'"\\;&|<>$`]/.test(next);
      if (escapable) escaped = true;
      else { cur += ch; hasCur = true; }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else { cur += ch; hasCur = true; }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      hasCur = true;
      continue;
    }
    if (/\s/.test(ch)) {
      push();
      if (ch === '\n' || ch === '\r') toks.push({ type: 'op', value: ';' });
      continue;
    }

    const three = input.slice(i, i + 3);
    if (three === '&>>' || three === '<<<' || /^\d>>$/.test(three)) {
      push(); toks.push({ type: 'op', value: three }); i += 2; continue;
    }
    const two = input.slice(i, i + 2);
    if (['&&', '||', '|&', '>>', '>|', '&>', '<<'].includes(two) || /^\d>$/.test(two)) {
      push(); toks.push({ type: 'op', value: two }); i += 1; continue;
    }
    if (ch === '|' || ch === '&' || ch === ';' || ch === '>' || ch === '<') {
      push(); toks.push({ type: 'op', value: ch }); continue;
    }
    cur += ch;
    hasCur = true;
  }
  push();
  return toks;
}

function bashPathSegments(command: string): Array<{ words: string[]; redirectTargets: string[]; inputTargets: string[] }> {
  const out: Array<{ words: string[]; redirectTargets: string[]; inputTargets: string[] }> = [];
  let words: string[] = [];
  let redirectTargets: string[] = [];
  let inputTargets: string[] = [];
  let expect: 'out' | 'in' | 'skip' | null = null;
  const push = () => {
    if (words.length || redirectTargets.length || inputTargets.length) out.push({ words, redirectTargets, inputTargets });
    words = [];
    redirectTargets = [];
    inputTargets = [];
  };

  for (const tok of tokenizeBashPathGuard(command)) {
    if (tok.type === 'op') {
      if (BASH_PATH_SEGMENT_OPS.has(tok.value)) {
        push();
        expect = null;
      } else if (BASH_OUTPUT_REDIR_OPS.has(tok.value)) {
        expect = 'out';
      } else if (BASH_FILE_INPUT_REDIR_OPS.has(tok.value)) {
        expect = 'in';
      } else if (BASH_NON_FILE_INPUT_REDIR_OPS.has(tok.value)) {
        expect = 'skip';
      } else {
        expect = null;
      }
      continue;
    }
    if (expect === 'out') {
      redirectTargets.push(tok.value);
      expect = null;
      continue;
    }
    if (expect === 'in') {
      inputTargets.push(tok.value);
      expect = null;
      continue;
    }
    if (expect === 'skip') {
      expect = null;
      continue;
    }
    words.push(tok.value);
  }
  push();
  return out;
}

function bashEffectiveCommand(words: string[]): { cmd: string; args: string[] } | null {
  let w = words.slice();
  while (w.length && (BASH_ENV_ASSIGN_RE.test(w[0]) || BASH_CONTROL_PREFIX_KEYWORDS.has(w[0]))) w = w.slice(1);
  if (!w.length) return null;
  let cmd = path.basename(w[0]).toLowerCase();

  if (cmd === 'env') {
    w = w.slice(1);
    while (w.length && (BASH_ENV_ASSIGN_RE.test(w[0]) || w[0].startsWith('-'))) w = w.slice(1);
    if (!w.length) return null;
    cmd = path.basename(w[0]).toLowerCase();
  }
  while (BASH_GUARD_WRAPPERS.has(cmd)) {
    w = w.slice(1);
    while (w.length && BASH_ENV_ASSIGN_RE.test(w[0])) w = w.slice(1);
    if (!w.length) return null;
    cmd = path.basename(w[0]).toLowerCase();
  }
  if (BASH_GUARD_PRIV_ESC.has(cmd)) {
    w = w.slice(1);
    while (w.length && w[0].startsWith('-')) w = w.slice(1);
    if (!w.length) return null;
    cmd = path.basename(w[0]).toLowerCase();
  }
  return { cmd, args: w.slice(1) };
}

/**
 * The protected-root mention guard is intentionally conservative because an
 * interpreter can mutate a literal protected path without using a shell
 * redirection that the path guard can inspect. Let only a small, auditable
 * read-only command subset continue to the normal read/write path checks.
 */
function bashProtectedRootMentionIsProvablyReadOnly(command: string): boolean {
  if (!command.trim() || /\$\(|`|[<>]\(/.test(command)) return false;
  const segments = bashPathSegments(command);
  if (!segments.length) return false;
  for (const segment of segments) {
    const effective = bashEffectiveCommand(segment.words);
    if (!effective || !BASH_PROTECTED_READ_ONLY_CMDS.has(effective.cmd)) return false;
    if (effective.cmd === 'find' && effective.args.some((arg) => BASH_FIND_MUTATING_ACTIONS.has(arg))) {
      return false;
    }
    if ((effective.cmd === 'rg' || effective.cmd === 'ag' || effective.cmd === 'ack')
      && effective.args.some((arg) => arg === '--pre' || arg.startsWith('--pre='))) {
      return false;
    }
  }
  return true;
}

function bashNonFlagOperands(args: string[], flagsWithValue: Set<string> = BASH_GENERIC_FLAGS_WITH_VALUE): string[] {
  const out: string[] = [];
  let endOfOptions = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (!endOfOptions && a === '--') { endOfOptions = true; continue; }
    if (!endOfOptions && a.startsWith('--target-directory=')) {
      out.push(a.slice('--target-directory='.length));
      continue;
    }
    if (!endOfOptions && a.startsWith('-')) {
      if (!a.includes('=') && flagsWithValue.has(a)) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

function bashEnvForPathResolution(ctx: ToolContext, workingDir: string): Record<string, string> {
  return {
    ...(ctx.state.sandboxEnv as Record<string, string> | undefined),
    COGSEED_OUTPUT_DIR: workingDir,
    PWD: workingDir,
    HOME: process.env.HOME || process.env.USERPROFILE || '',
  };
}

/**
 * 收集命令里**自己赋值**的字面变量（`DIR=/x/y; cat "$DIR/f"`）。
 *
 * 这类变量静态可验证：值就在同一条命令里，且不含 `$` / 反引号 / `%VAR%`。
 * 此前它们被当作"未解析变量"一律拒绝，于是模型写
 * `V=<workspace>/out; cat "$V/$f"` 这种自给自足的读命令也会被挡
 * （2026-10-12 日志里的 `E_BASH_DYNAMIC_PATH_UNSUPPORTED ... "$V/$f"`）。
 *
 * 只收字面 RHS：`DIR=$OTHER` / `DIR=$(cmd)` / 反引号取值都不进，
 * 避免把不可验证的值洗成可验证的。
 */
export function collectLiteralShellAssignments(command: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pattern = /(?:^|[;&|(\s])(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=("[^"]*"|'[^']*'|[^\s;&|()]+)/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(command)) !== null) {
    const name = match[1];
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!value) continue;
    if (value.includes('$') || value.includes('`') || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value)) continue;
    out[name] = value;
  }
  return out;
}

export function expandKnownShellPathVars(raw: string, env: Record<string, string>): { value: string; dynamic: boolean } {
  let dynamic = false;
  const value = path.normalize(replaceKnownShellEnvTokens(raw, env, () => { dynamic = true; }));
  return {
    value,
    dynamic: dynamic || value.includes('$') || value.includes('`') || /%[A-Za-z_][A-Za-z0-9_]*%/.test(value),
  };
}

type StaticForLoopItem = {
  raw: string;
  expanded: string;
  baseDir: string;
};

function singleSegmentGlobToRegExp(pattern: string): RegExp | null {
  if (!pattern || pattern.includes('/') || pattern.includes('\\') || pattern.includes('{') || pattern.includes('}')) {
    return null;
  }
  let rx = '^';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') rx += '.*';
    else if (ch === '?') rx += '.';
    else if (ch === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close < 0) return null;
      const cls = pattern.slice(i + 1, close).replace(/^!/, '^');
      rx += `[${cls}]`;
      i = close;
    } else {
      rx += ch.replace(/[.+^$|()\\]/g, '\\$&');
    }
  }
  rx += '$';
  try {
    return new RegExp(rx);
  } catch {
    return null;
  }
}

function splitSingleSegmentGlob(value: string, baseDir: string): { dir: string; pattern: string } | null {
  const globAt = value.search(/[*?\[\]{}]/);
  if (globAt < 0) return null;
  // Multi-level globs (`**/*.md`, `*/*.md`) or brace globs stay rejected (fail closed).
  const tailFromGlob = value.slice(globAt);
  if (tailFromGlob.includes('/') || tailFromGlob.includes('\\') || tailFromGlob.includes('{') || tailFromGlob.includes('}')) {
    return null;
  }
  const slashIdx = Math.max(value.lastIndexOf('/'), value.lastIndexOf('\\'));
  const dirPart = slashIdx >= 0 ? value.slice(0, slashIdx) || '/' : '.';
  const pattern = slashIdx >= 0 ? value.slice(slashIdx + 1) : value;
  if (!singleSegmentGlobToRegExp(pattern)) return null;
  return { dir: path.resolve(baseDir, dirPart), pattern };
}

/**
 * Collect statically verifiable POSIX `for <var> in <items>` loop bindings.
 *
 * Only admits items with no dynamic expansion (`$(...)`, backticks, unknown
 * `$VAR`), no multi-level globs (no path separator after wildcard), and a
 * statically known working directory at the loop site. Used exclusively for
 * read-candidate resolution — write candidates remain strict.
 */
export function collectStaticForLoopBindings(
  command: string,
  workingDir: string,
  env: Record<string, string>,
): Map<string, StaticForLoopItem[]> {
  const out = new Map<string, StaticForLoopItem[]>();
  const poisoned = new Set<string>();
  let currentDir: string | null = workingDir;

  for (const seg of bashPathSegments(command)) {
    const words = seg.words;
    if (!words.length) continue;

    // Any dynamic assignment to a variable in the same command poisons it.
    for (const w of words) {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(w);
      if (m && (m[2].includes('$') || m[2].includes('`'))) {
        poisoned.add(m[1]);
        out.delete(m[1]);
      }
    }

    if (
      words[0] === 'for'
      && words.length >= 4
      && /^[A-Za-z_][A-Za-z0-9_]*$/.test(words[1])
      && words[2] === 'in'
    ) {
      const varName = words[1];
      if (poisoned.has(varName)) continue;
      const rawItems = words.slice(3);
      const parsed: StaticForLoopItem[] = [];
      let allStatic = rawItems.length > 0;
      for (const rawItem of rawItems) {
        const trimmed = String(rawItem || '').trim();
        if (!trimmed || trimmed.includes('$(') || trimmed.includes('`')) {
          allStatic = false;
          break;
        }
        const expanded = expandKnownShellPathVars(trimmed, env);
        if (expanded.dynamic) {
          allStatic = false;
          break;
        }
        let val = expanded.value;
        if (val === '~' || val.startsWith('~/')) {
          const home = env.HOME || process.env.HOME || process.env.USERPROFILE || '';
          if (!home) {
            allStatic = false;
            break;
          }
          val = path.join(home, val.slice(2));
        }
        if (!currentDir && !path.isAbsolute(val)) {
          allStatic = false;
          break;
        }
        const baseDir = currentDir ?? workingDir;
        if (/[*?\[\]{}]/.test(val) && !splitSingleSegmentGlob(val, baseDir)) {
          allStatic = false;
          break;
        }
        parsed.push({ raw: trimmed, expanded: val, baseDir });
      }
      if (!allStatic || out.has(varName)) {
        poisoned.add(varName);
        out.delete(varName);
      } else {
        out.set(varName, parsed);
      }
      continue;
    }

    const eff = bashEffectiveCommand(words);
    if (!eff) continue;
    if (eff.cmd === 'cd' || eff.cmd === 'pushd') {
      const target = bashNonFlagOperands(eff.args)[0];
      if (!target || !currentDir || /[*?\[\]{}]/.test(target)) {
        currentDir = null;
      } else {
        const resolved = resolveBashCandidate(target, currentDir, env);
        currentDir = resolved?.abs && !resolved.dynamic ? resolved.abs : null;
      }
    } else if (eff.cmd === 'popd') {
      currentDir = null;
    }
  }

  return out;
}

function findReferencedForLoopVar(
  raw: string,
  bindings: Map<string, StaticForLoopItem[]>,
): string | null {
  if (!bindings.size || !raw.includes('$') || raw.includes('$(') || raw.includes('`')) return null;
  let found: string | null = null;
  const re = /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(raw)) !== null) {
    const name = m[1] || m[2];
    if (!bindings.has(name)) continue;
    if (found && found !== name) return null; // Multiple distinct loop vars in one operand: fail closed.
    found = name;
  }
  return found;
}

function addBashReadCandidate(
  out: BashPathCandidate[],
  raw: string,
  reason: string,
  workingDir: string,
  env: Record<string, string>,
  forLoopBindings?: Map<string, StaticForLoopItem[]>,
): void {
  const loopVar = forLoopBindings ? findReferencedForLoopVar(raw, forLoopBindings) : null;
  if (!loopVar || !forLoopBindings) {
    addBashCandidate(out, raw, reason, workingDir, env);
    return;
  }
  const items = forLoopBindings.get(loopVar) || [];
  if (!items.length) {
    addBashCandidate(out, raw, reason, workingDir, env);
    return;
  }
  const varRe = new RegExp(`\\$(?:\\{${loopVar}\\}|${loopVar}(?![A-Za-z0-9_]))`, 'g');
  for (const item of items) {
    const substituted = raw.replace(varRe, () => item.expanded);
    const expanded = expandKnownShellPathVars(substituted, env);
    if (expanded.dynamic) {
      out.push({ raw, reason, dynamic: true });
      return;
    }
    let val = expanded.value;
    if (val === '~' || val.startsWith('~/')) {
      const home = env.HOME || process.env.HOME || process.env.USERPROFILE || '';
      if (!home) {
        out.push({ raw, reason, dynamic: true });
        return;
      }
      val = path.join(home, val.slice(2));
    }
    if (/[*?\[\]{}]/.test(val)) {
      const split = splitSingleSegmentGlob(val, item.baseDir);
      if (!split) {
        out.push({ raw, reason, dynamic: true });
        return;
      }
      out.push({
        raw: `${raw} (${item.raw})`,
        reason,
        abs: split.dir,
        globDir: split.dir,
        globPattern: split.pattern,
      });
    } else {
      out.push({
        raw: `${raw} (${item.raw})`,
        reason,
        abs: path.resolve(item.baseDir, val),
      });
    }
  }
}

function resolveBashCandidate(raw: string, workingDir: string, env: Record<string, string>): { abs?: string; dynamic?: boolean } | null {
  const trimmed = String(raw || '').trim();
  if (!trimmed || trimmed === '-' || /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) return null;
  const expanded = expandKnownShellPathVars(trimmed, env);
  if (expanded.dynamic) return { dynamic: true };
  let value = expanded.value;
  if (value === '~' || value.startsWith('~/')) {
    const home = env.HOME || process.env.HOME || process.env.USERPROFILE || '';
    if (!home) return { dynamic: true };
    value = path.join(home, value.slice(2));
  }
  const globAt = value.search(/[*?\[\]{}]/);
  if (globAt >= 0) {
    const prefix = value.slice(0, globAt);
    value = prefix.endsWith(path.sep) ? prefix.slice(0, -1) : path.dirname(prefix || '.');
  }
  return { abs: path.resolve(workingDir, value) };
}

function addBashCandidate(
  out: BashPathCandidate[],
  raw: string,
  reason: string,
  workingDir: string,
  env: Record<string, string>,
): void {
  const resolved = resolveBashCandidate(raw, workingDir, env);
  if (!resolved) return;
  out.push({ raw, reason, ...(resolved.abs ? { abs: resolved.abs } : {}), ...(resolved.dynamic ? { dynamic: true } : {}) });
}

function addBashCurlTargets(out: BashPathCandidate[], args: string[], workingDir: string, env: Record<string, string>): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-o' || a === '--output') && args[i + 1]) addBashCandidate(out, args[++i], 'download output', workingDir, env);
    else if (a.startsWith('--output=')) addBashCandidate(out, a.slice('--output='.length), 'download output', workingDir, env);
  }
}

function addBashWgetTargets(out: BashPathCandidate[], args: string[], workingDir: string, env: Record<string, string>): void {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if ((a === '-O' || a === '--output-document') && args[i + 1]) addBashCandidate(out, args[++i], 'download output', workingDir, env);
    else if (a.startsWith('--output-document=')) addBashCandidate(out, a.slice('--output-document='.length), 'download output', workingDir, env);
  }
}

function gitCloneDestination(args: string[], gh = false): string | null {
  const start = gh ? 2 : 1;
  const operands = _cloneOperands(gh ? ['gh', 'repo', 'clone', ...args.slice(2)] : ['git', 'clone', ...args.slice(1)], gh ? 3 : 2);
  if (!operands[0]) return null;
  return operands[1] || _repoDefaultDir(operands[0] || args[start] || 'repo');
}

function tarFileOperand(args: string[]): string | null {
  const fIdx = args.findIndex((a) => a === '-f' || a === '--file');
  if (fIdx >= 0 && args[fIdx + 1]) return args[fIdx + 1];
  const eq = args.find((a) => a.startsWith('--file='));
  if (eq) return eq.slice('--file='.length);
  const clustered = args.find((a) => /^-[A-Za-z]*f[A-Za-z]*$/.test(a));
  if (clustered) {
    const idx = args.indexOf(clustered);
    if (idx >= 0 && args[idx + 1]) return args[idx + 1];
  }
  return null;
}

function bashScriptOperand(cmd: string, args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') return args[i + 1] || null;
    if (a === '-') return null;
    if (cmd === 'node' && (a === '-e' || a === '--eval' || a === '-p' || a === '--print')) {
      i += 1;
      continue;
    }
    if ((cmd === 'python' || cmd === 'python3') && (a === '-c' || a === '-m')) {
      i += 1;
      continue;
    }
    if ((cmd === 'perl' || cmd === 'ruby' || cmd === 'php') && (a === '-e' || a === '-E')) {
      i += 1;
      continue;
    }
    if (a === '-c') {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    return a;
  }
  return null;
}

function grepReadOperands(args: string[]): string[] {
  const operands = bashNonFlagOperands(args, BASH_GREP_FLAGS_WITH_VALUE);
  if (!operands.length) return [];
  const hasPatternFlag = args.some((a) => a === '-e' || a === '--regexp' || a.startsWith('--regexp='));
  return hasPatternFlag ? operands : operands.slice(1);
}

function findReadOperands(args: string[]): string[] {
  const operands: string[] = [];
  let i = 0;
  // Find's global options precede its path list. -D/-O may consume the
  // following token; the remaining non-option tokens before the expression
  // are the only paths that need filesystem read checks.
  while (i < args.length) {
    const arg = args[i];
    if (arg === '-H' || arg === '-L' || arg === '-P' || /^-[DO]\d*$/.test(arg)) {
      i += 1;
      if ((arg === '-D' || arg === '-O') && i < args.length) i += 1;
      continue;
    }
    break;
  }
  for (; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--') {
      if (args[i + 1]) operands.push(args[i + 1]);
      break;
    }
    if (arg.startsWith('-') || arg === '(' || arg === ')' || arg === '!' || arg === ',') break;
    operands.push(arg);
  }
  return operands;
}

function sedReadOperands(args: string[]): string[] {
  if (args.some((a) => a === '-i' || a.startsWith('-i'))) return [];
  const operands = bashNonFlagOperands(args);
  if (!operands.length) return [];
  const hasScriptFlag = args.some((a) => a === '-e' || a === '-f' || a === '--expression' || a === '--file' || a.startsWith('--expression=') || a.startsWith('--file='));
  return hasScriptFlag ? operands : operands.slice(1);
}

function awkReadOperands(args: string[]): string[] {
  const operands = bashNonFlagOperands(args, BASH_AWK_FLAGS_WITH_VALUE);
  if (!operands.length) return [];
  const hasScriptFile = args.some((a) => a === '-f' || a.startsWith('-f') || a === '--file' || a.startsWith('--file='));
  return hasScriptFile ? operands : operands.slice(1);
}

function collectBashMutationCandidates(command: string, workingDir: string, env: Record<string, string>): BashPathCandidate[] {
  const out: BashPathCandidate[] = [];
  for (const seg of bashPathSegments(command)) {
    for (const target of seg.redirectTargets) addBashCandidate(out, target, 'redirection', workingDir, env);
    const eff = bashEffectiveCommand(seg.words);
    if (!eff) continue;
    const { cmd, args } = eff;

    if (BASH_MUTATE_ALL_OPERANDS.has(cmd)) {
      for (const operand of bashNonFlagOperands(args)) addBashCandidate(out, operand, cmd, workingDir, env);
    } else if (BASH_DEST_LAST_OPERAND.has(cmd)) {
      const operands = bashNonFlagOperands(args);
      if (operands.length) addBashCandidate(out, operands[operands.length - 1], cmd, workingDir, env);
    } else if (cmd === 'tee') {
      for (const operand of bashNonFlagOperands(args, new Set(['-a', '-i', '-p', '--append', '--ignore-interrupts']))) {
        addBashCandidate(out, operand, 'tee output', workingDir, env);
      }
    } else if (cmd === 'dd') {
      for (const a of args) if (a.startsWith('of=')) addBashCandidate(out, a.slice(3), 'dd output', workingDir, env);
    } else if (cmd === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i'))) {
      for (const operand of bashNonFlagOperands(args).filter((a) => {
        const r = resolveBashCandidate(a, workingDir, env);
        return !!r?.abs && fs.existsSync(r.abs);
      })) addBashCandidate(out, operand, 'sed in-place edit', workingDir, env);
    } else if (cmd === 'perl' && args.some((a) => /^-.*i/.test(a))) {
      for (const operand of bashNonFlagOperands(args).filter((a) => {
        const r = resolveBashCandidate(a, workingDir, env);
        return !!r?.abs && fs.existsSync(r.abs);
      })) addBashCandidate(out, operand, 'perl in-place edit', workingDir, env);
    } else if (cmd === 'curl') {
      addBashCurlTargets(out, args, workingDir, env);
    } else if (cmd === 'wget') {
      addBashWgetTargets(out, args, workingDir, env);
    } else if (cmd === 'git' && args[0] === 'clone') {
      const dest = gitCloneDestination(args);
      if (dest) addBashCandidate(out, dest, 'git clone destination', workingDir, env);
    } else if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'clone') {
      const dest = gitCloneDestination(args, true);
      if (dest) addBashCandidate(out, dest, 'gh repo clone destination', workingDir, env);
    } else if (cmd === 'tar' && args.some((a) => /^-.*x/.test(a) || a === '--extract')) {
      const cIdx = args.findIndex((a) => a === '-C' || a === '--directory');
      const eq = args.find((a) => a.startsWith('--directory='));
      if (cIdx >= 0 && args[cIdx + 1]) addBashCandidate(out, args[cIdx + 1], 'tar extract directory', workingDir, env);
      else if (eq) addBashCandidate(out, eq.slice('--directory='.length), 'tar extract directory', workingDir, env);
    } else if (cmd === 'unzip') {
      const dIdx = args.findIndex((a) => a === '-d');
      if (dIdx >= 0 && args[dIdx + 1]) addBashCandidate(out, args[dIdx + 1], 'unzip output directory', workingDir, env);
    }
  }
  return out;
}

function collectBashReadCandidates(
  command: string,
  workingDir: string,
  env: Record<string, string>,
  forLoopBindings?: Map<string, StaticForLoopItem[]>,
): BashPathCandidate[] {
  const out: BashPathCandidate[] = [];
  let currentDir = workingDir;
  let dirValid = true;
  const add = (raw: string, reason: string) =>
    addBashReadCandidate(out, raw, reason, dirValid ? currentDir : workingDir, env, forLoopBindings);

  for (const seg of bashPathSegments(command)) {
    for (const target of seg.inputTargets) add(target, 'input redirection');
    const eff = bashEffectiveCommand(seg.words);
    if (!eff) continue;
    const { cmd, args } = eff;

    if (cmd === 'find') {
      for (const operand of findReadOperands(args)) add(operand, cmd);
    } else if (BASH_READ_ALL_OPERANDS.has(cmd)) {
      for (const operand of bashNonFlagOperands(args)) add(operand, cmd);
    } else if (BASH_READ_PATTERN_FIRST_CMDS.has(cmd)) {
      for (const operand of grepReadOperands(args)) add(operand, cmd);
    } else if (cmd === 'sed') {
      for (const operand of sedReadOperands(args)) add(operand, 'sed read');
    } else if (cmd === 'awk') {
      for (const operand of awkReadOperands(args)) add(operand, 'awk read');
    } else if (cmd === 'cd' || cmd === 'pushd') {
      const operand = bashNonFlagOperands(args)[0];
      if (operand) {
        addBashCandidate(out, operand, cmd, dirValid ? currentDir : workingDir, env);
        if (dirValid && !/[*?\[\]{}]/.test(operand)) {
          const resolved = resolveBashCandidate(operand, currentDir, env);
          if (resolved?.abs && !resolved.dynamic) currentDir = resolved.abs;
          else dirValid = false;
        } else {
          dirValid = false;
        }
      } else {
        dirValid = false;
      }
    } else if (cmd === 'popd') {
      dirValid = false;
    } else if (BASH_DEST_LAST_OPERAND.has(cmd)) {
      const operands = bashNonFlagOperands(args);
      for (const operand of operands.slice(0, -1)) add(operand, `${cmd} source`);
    } else if (BASH_READ_SCRIPT_CMDS.has(cmd)) {
      const operand = bashScriptOperand(cmd, args);
      if (operand) add(operand, `${cmd} script`);
    } else if (cmd === 'tar') {
      const operand = tarFileOperand(args);
      if (operand) add(operand, 'tar archive');
    } else if (cmd === 'unzip') {
      const operand = bashNonFlagOperands(args)[0];
      if (operand) add(operand, 'unzip archive');
    }
  }
  return out;
}

function bashScopedRootsFor(opts: LocalToolsOpts, workingDir: string): string[] {
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'root') {
    // The single root is both the read and the write ceiling; it is also the
    // macOS write-sandbox scope passed to SandboxExecutor.
    return [reception.root];
  }
  if (reception.kind === 'unavailable') return [];
  if (localAccessAllowsOutsideWorkspace()) return [];
  const roots = allowedRootsFor(opts);
  if (!opts.userId && workingDir) roots.push(workingDir);
  return roots;
}

function bashWritableRootsFor(opts: LocalToolsOpts, workingDir: string): string[] {
  return bashScopedRootsFor(opts, workingDir);
}

function guardBashScopedPath(opts: LocalToolsOpts, abs: string, workingDir: string, access: 'read' | 'write'): string | null {
  if (access === 'write') {
    const protectedRoot = protectedRootForPath(opts, abs);
    if (protectedRoot) return protectedWriteError(abs, protectedRoot);
  }
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'unavailable') return reception.error;
  if (reception.kind === 'root') {
    // Never fall through to the global allow-all lane in a reception turn.
    if (isPathAllowed(abs, [reception.root])) return null;
    const code = access === 'read' ? 'E_BASH_READ_PATH_OUT_OF_SCOPE' : 'E_BASH_PATH_OUT_OF_SCOPE';
    return errText(
      code,
      `bash ${access} target is outside the confirmed reception root ${reception.root}: ${abs}. A trusted reception turn may only touch that single root.`,
    );
  }
  const roots = bashScopedRootsFor(opts, workingDir);
  if (!roots.length) {
    return localAccessAllowsOutsideWorkspace()
      ? null
      : errText('E_NO_SCOPE', `no ${access === 'read' ? 'readable' : 'writable'} roots for this bash command`);
  }
  if (isPathAllowed(abs, roots)) return null;
  if (!localAccessAllowsOutsideWorkspace()) {
    return errText(
      'E_PATH_OUT_OF_SCOPE',
      `bash target is outside the current workspace/attachment scope and the current access mode only allows workspace files: ${abs}`,
    );
  }
  return null;
}

function guardBashWritablePath(opts: LocalToolsOpts, abs: string, workingDir: string): string | null {
  return guardBashScopedPath(opts, abs, workingDir, 'write');
}

/** The shell process cwd is part of the reception ceiling: a command whose cwd
 *  is outside the confirmed root could reach the rest of the disk regardless of
 *  the per-target path checks. Refuse instead of retargeting to a default root. */
function guardBashWorkingDir(opts: LocalToolsOpts, workingDir: string): string | null {
  const reception = resolveReceptionRoot(opts.receptionRoot);
  if (reception.kind === 'unavailable') return reception.error;
  if (reception.kind !== 'root') return null;
  if (!workingDir || !path.isAbsolute(workingDir) || !isPathAllowed(workingDir, [reception.root])) {
    return errText(
      'E_BASH_CWD_OUT_OF_SCOPE',
      `bash working directory is outside the confirmed reception root ${reception.root}: ${workingDir || '<missing>'}. A trusted reception turn cannot execute from another directory.`,
    );
  }
  return null;
}

/** Command-position scanner used only by the reception fail-closed gate. It
 *  tolerates the shell punctuation that can be glued to a command word
 *  (`(cd`, `{cd`, `!cd`), env assignments and the wrapper commands the normal
 *  path resolver already unwraps. A command word that is escaped, expanded or
 *  written in function syntax is reported as unprovable instead of being
 *  mistaken for a literal program name.
 *
 *  Privilege escalation is returned as the command position (not unwrapped):
 *  its own option/value parsing is ambiguous, so the reception gate refuses it
 *  instead of pretending the wrapped command was inspected. */
type BashReceptionCommandPosition =
  | { kind: 'command'; cmd: string; args: string[] }
  | { kind: 'unprovable'; word: string };

function bashReceptionCommandPosition(words: string[]): BashReceptionCommandPosition | null {
  let i = 0;
  while (i < words.length) {
    const raw = words[i];
    const w = raw.replace(/^[({!]+/, '');
    if (!w) { i += 1; continue; }
    if (BASH_ENV_ASSIGN_RE.test(w)) { i += 1; continue; }
    const base = path.basename(w).toLowerCase();
    if (base === 'function') return { kind: 'unprovable', word: raw };
    if (BASH_RECEPTION_RESERVED_WORDS.has(base)) { i += 1; continue; }
    if (BASH_GUARD_WRAPPERS.has(base)) {
      i += 1;
      while (i < words.length && (words[i].startsWith('-') || BASH_ENV_ASSIGN_RE.test(words[i]))) i += 1;
      continue;
    }
    // `\cd` (the shell drops the backslash), `$C`/`${C}` (variable indirection),
    // `$(echo cd)`/backticks and `f()` can all expand to a different program —
    // including a cwd change or an uninspected shell. Refuse instead of
    // assuming the literal word is what runs.
    if (BASH_RECEPTION_UNPROVABLE_COMMAND_WORD_RE.test(w)) {
      return { kind: 'unprovable', word: raw };
    }
    return { kind: 'command', cmd: base, args: words.slice(i + 1) };
  }
  return null;
}

/** A shell whose script body arrives on stdin (`printf '…' | sh`,
 *  `sh < file`, `sh <<EOF`) executes text the command line never shows, so the
 *  static scanner cannot see its paths. Only an explicit script operand inside
 *  the confirmed root keeps the body bounded by the path/OS checks. */
function bashReceptionShellFedByStdin(command: string): string | null {
  let fedByPipe = false;
  let redirectsStdin = false;
  let expectInputTarget = false;
  let skipNextWord = false;
  let atCommandPosition = true;
  let shellAtCommandPosition: string | null = null;
  let denied: string | null = null;

  const finishSegment = () => {
    if (!denied && shellAtCommandPosition && (fedByPipe || redirectsStdin)) {
      denied = shellAtCommandPosition;
    }
    fedByPipe = false;
    redirectsStdin = false;
    expectInputTarget = false;
    skipNextWord = false;
    atCommandPosition = true;
    shellAtCommandPosition = null;
  };

  for (const tok of tokenizeBashPathGuard(command)) {
    if (tok.type === 'op') {
      if (tok.value === '|' || tok.value === '|&') {
        finishSegment();
        fedByPipe = true;
      } else if (tok.value === '<' || tok.value === '<<' || tok.value === '<<<') {
        expectInputTarget = true;
      } else if (BASH_OUTPUT_REDIR_OPS.has(tok.value)) {
        skipNextWord = true;
      } else if (BASH_PATH_SEGMENT_OPS.has(tok.value)) {
        finishSegment();
      } else {
        expectInputTarget = false;
        skipNextWord = false;
      }
      continue;
    }
    if (expectInputTarget) { redirectsStdin = true; expectInputTarget = false; continue; }
    if (skipNextWord) { skipNextWord = false; continue; }
    if (!atCommandPosition) continue;
    const word = tok.value.replace(/^[({!]+/, '');
    if (!word || word.startsWith('-')) continue;
    if (BASH_ENV_ASSIGN_RE.test(word)) continue;
    const base = path.basename(word).toLowerCase();
    if (BASH_RECEPTION_RESERVED_WORDS.has(base)) continue;
    if (BASH_GUARD_WRAPPERS.has(base) || BASH_GUARD_PRIV_ESC.has(base)) continue;
    atCommandPosition = false;
    if (BASH_RECEPTION_SHELL_CMDS.has(base)) shellAtCommandPosition = base;
  }
  finishSegment();
  return denied;
}

/** Remove quoted/escaped text so operator detection cannot be fooled by an `&`
 *  inside a string (and cannot fire on one). */
function stripBashQuotedText(command: string): string {
  let out = '';
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; continue; }
    if (ch === '\\') { i += 1; continue; }
    out += ch;
  }
  return out;
}

/**
 * Reception fail-closed gate: forms that change the path-resolution base or
 * inject a script body cannot be proven to stay inside the single confirmed
 * root by static inspection, so a trusted reception shell refuses them.
 *
 * Covered (rejected): `cd` / `pushd` / `popd` (any operand, including no
 * operand — `cd` would jump to $HOME while the static resolver still resolves
 * later relative paths against R), `source` / `.` / `eval`, escaped or
 * variable/command-substituted command words (`\cd`, `$C`, `${C}`, `$(…)`,
 * backticks), function definitions (`f() { cd …; }`), a shell fed by a pipe or
 * stdin redirection (`printf '…' | sh`, `sh < file`), shell `-c` inline scripts
 * (`sh -c '…'`, `bash -lc '…'`) and `git -C` / `--git-dir` / `--work-tree`
 * path overrides. This is "unprovable ⇒ refuse" for the forms this heuristic
 * can recognise, not a complete shell proof: interpreter inline code
 * (`python -c`), dynamically assembled script text, arbitrary child processes
 * and network remain OS-sandbox territory (see s2-round2.md §13).
 */
function guardBashReceptionUnprovableForm(command: string): string | null {
  // The shell removes a backslash-newline continuation before word splitting
  // (`c\` newline `d` runs `cd`), so analyse the continuation-free form.
  const normalized = command.replace(/\\\r?\n/g, '');
  if (BASH_RECEPTION_COMMAND_SUBSTITUTION_RE.test(normalized)) {
    return errText(
      'E_BASH_UNPROVABLE_IN_RECEPTION',
      'command substitution (`$(…)`, backticks, `<(...)`/`>(...)`) evaluates text the static path guard cannot inspect. Refusing (fail closed); run the literal command instead.',
    );
  }
  if (BASH_RECEPTION_FUNCTION_KEYWORD_RE.test(normalized) || BASH_RECEPTION_FUNCTION_DEF_RE.test(normalized)) {
    return errText(
      'E_BASH_UNPROVABLE_IN_RECEPTION',
      'this command defines a shell function; the static path guard does not inspect function bodies, which can change directory or source/evaluate a script. Refusing (fail closed); write the commands literally.',
    );
  }
  for (const segment of bashPathSegments(normalized)) {
    const position = bashReceptionCommandPosition(segment.words);
    if (!position) continue;
    if (position.kind === 'unprovable') {
      return errText(
        'E_BASH_UNPROVABLE_IN_RECEPTION',
        `the command word \`${position.word}\` uses an escape, variable/command substitution or function syntax, so the application cannot prove which program actually runs (it could expand to \`cd\` or a shell). Refusing (fail closed); write the literal command.`,
      );
    }
    const { cmd, args } = position;
    if (BASH_GUARD_PRIV_ESC.has(cmd)) {
      return errText(
        'E_BASH_UNPROVABLE_IN_RECEPTION',
        `\`${cmd}\` privilege escalation cannot be proven to stay inside the confirmed root. Refusing (fail closed); run the command without elevation.`,
      );
    }
    if (BASH_RECEPTION_CWD_CHANGE_CMDS.has(cmd) || BASH_RECEPTION_SCRIPT_INJECTION_CMDS.has(cmd)) {
      return errText(
        'E_BASH_UNPROVABLE_IN_RECEPTION',
        `\`${cmd}\` changes the path-resolution base or injects a script body, so this trusted reception shell cannot prove it stays inside the confirmed root. Refusing (fail closed); give explicit paths inside the root instead of changing directories or sourcing/evaluating scripts.`,
      );
    }
    if (BASH_RECEPTION_SHELL_CMDS.has(cmd) && args.some((a) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(a))) {
      return errText(
        'E_BASH_UNPROVABLE_IN_RECEPTION',
        `\`${cmd} -c\` runs an inline script body the static path guard cannot inspect. Refusing (fail closed); pass the script as a file inside the confirmed root.`,
      );
    }
    if (cmd === 'git' && args.some((a) => (
      a === '-C' || /^-C./.test(a) || a === '--git-dir' || a.startsWith('--git-dir=')
      || a === '--work-tree' || a.startsWith('--work-tree=')
    ))) {
      return errText(
        'E_BASH_UNPROVABLE_IN_RECEPTION',
        '`git -C` / `--git-dir` / `--work-tree` retargets the repository root outside the checked path set. Refusing (fail closed); run git with the confirmed root as the working directory.',
      );
    }
  }
  const stdinFedShell = bashReceptionShellFedByStdin(normalized);
  if (stdinFedShell) {
    return errText(
      'E_BASH_UNPROVABLE_IN_RECEPTION',
      `\`${stdinFedShell}\` would read its script from a pipe or stdin redirection, so the body stays invisible to the static path guard. Refusing (fail closed); pass the script as an explicit file inside the confirmed root.`,
    );
  }
  return null;
}

/** True where the S2b strict deny-default sandbox can actually be applied
 *  (mirrors the executor's platform/exec gate; the executor still runs its own
 *  self-check and fails closed). */
function strictReceptionSandboxAvailable(): boolean {
  return process.platform === 'darwin' && fs.existsSync(DEFAULT_SANDBOX_EXEC);
}

/**
 * Reception fail-closed gate for background execution.
 *
 * The SDK `run_in_background` lane is accepted only where the S2b strict
 * deny-default sandbox is available: that package proves with real
 * `sandbox-exec` that the detached child inherits the ROOT/scratch write scope,
 * the in-ROOT log-path check and the no-network profile. Without that proven OS
 * constraint a background process would outlive one receiver approval with no
 * ceiling, so it is refused here (fail closed).
 *
 * The shell's own self-backgrounding forms (`&`, `nohup`, `setsid`, …) do not
 * go through the executor's `executeBackground` log/scratch contract at all, so
 * their lifecycle is unproven even under the OS sandbox and they are refused on
 * every reception turn.
 */
function guardBashReceptionBackground(input: Record<string, unknown>, command: string): string | null {
  if (input.run_in_background === true && !strictReceptionSandboxAvailable()) {
    return errText(
      'E_RECEPTION_BACKGROUND_SHELL_UNAVAILABLE',
      'a trusted reception shell cannot run in the background without the proven macOS deny-default sandbox. Run the command in the foreground (add a bounded timeout) instead of run_in_background=true.',
    );
  }
  for (const segment of bashPathSegments(command)) {
    let i = 0;
    while (i < segment.words.length && BASH_ENV_ASSIGN_RE.test(segment.words[i])) i += 1;
    const first = segment.words[i]
      ? path.basename(segment.words[i].replace(/^[({!]+/, '')).toLowerCase()
      : '';
    if (BASH_RECEPTION_BACKGROUND_LAUNCHERS.has(first)) {
      return errText(
        'E_RECEPTION_BACKGROUND_SHELL_UNAVAILABLE',
        `\`${first}\` launches a process outside the executor's approved background lane (in-ROOT log + scratch contract). A trusted reception shell refuses this unproven background form (fail closed).`,
      );
    }
  }
  // A single `&` background operator (not `&&`, `&>`, `>&`). Quoted text is
  // removed first so a literal `&` inside a string cannot trigger or hide it.
  if (/(^|[^&>])&(?!&|>)/.test(stripBashQuotedText(command))) {
    return errText(
      'E_RECEPTION_BACKGROUND_SHELL_UNAVAILABLE',
      'the `&` background operator leaves a process running after the approved command returns. A trusted reception shell accepts only foreground commands (fail closed).',
    );
  }
  return null;
}

async function gateBashPathAccess(
  opts: LocalToolsOpts,
  abs: string,
  workingDir: string,
  access: 'read' | 'write',
  ctx?: ToolContext,
): Promise<BashPathGateResult> {
  const denied = guardBashScopedPath(opts, abs, workingDir, access);
  if (denied) return { error: denied, approvedReasons: [] };
  // The whole command will receive a single receiver decision after all path
  // checks. This defers only the sensitive-path prompt, never sandbox admission.
  if (opts.beforeShellApproval) return { error: null, approvedReasons: [] };
  return gateSensitiveLocalPathDetailed(opts, abs, 'bash', access, ctx);
}

function mergeRiskReasons(target: LocalAccessRiskCategory[], source: readonly LocalAccessRiskCategory[]): void {
  for (const reason of source) if (!target.includes(reason)) target.push(reason);
}

async function guardBashPathCandidates(
  opts: LocalToolsOpts,
  ctx: ToolContext,
  workingDir: string,
  candidates: BashPathCandidate[],
  access: 'read' | 'write',
  readGuidance?: string,
): Promise<BashFilesystemGuardResult> {
  const approvedReasons: LocalAccessRiskCategory[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = c.abs
      ? (c.globDir && c.globPattern ? `${c.abs}::glob:${c.globPattern}` : c.abs)
      : `dynamic:${c.raw}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (c.dynamic || !c.abs) {
      return {
        result: {
          content: errText(
            'E_BASH_DYNAMIC_PATH_UNSUPPORTED',
            `bash ${c.reason} target "${c.raw}" uses an unresolved variable, command substitution, or glob that the application cannot verify. `
            + (access === 'write'
              ? 'Use an explicit path inside the workspace, or use write_file/edit_file/delete_file for file changes. '
              : readGuidance ?? 'Rewrite it one of these ways: give a literal path; use a glob with a literal base directory (dir/*.md); '
                + 'pin the variable in the same command (DIR=<literal path>; cat "$DIR/name"); or `cd <literal dir>` first and use '
                + 'a plain relative name. '),
          ),
          isError: true,
        },
        approvedReasons,
      };
    }
    const gated = await gateBashPathAccess(opts, c.abs, workingDir, access, ctx);
    mergeRiskReasons(approvedReasons, gated.approvedReasons);
    if (gated.error) {
      log.warn(access === 'write' ? 'bash filesystem mutation scope reject' : 'bash filesystem read scope reject', {
        user_id: maskId(opts.userId),
        path: logPathRef(c.abs),
        reason: c.reason,
      });
      return {
        result: {
          content: errText(
            access === 'write' ? 'E_BASH_PATH_OUT_OF_SCOPE' : 'E_BASH_READ_PATH_OUT_OF_SCOPE',
            `bash ${c.reason} target is not ${access === 'write' ? 'writable' : 'readable'}: ${c.raw} -> ${c.abs}. ${gated.error}`,
          ),
          isError: true,
        },
        approvedReasons,
      };
    }
    // For static single-directory glob candidates expanded from a `for` loop,
    // verify every concrete matched entry AFTER the base directory itself has
    // passed scope + sensitive checks, catching escaping or sensitive symlinks.
    if (access === 'read' && c.globDir && c.globPattern) {
      const matcher = singleSegmentGlobToRegExp(c.globPattern);
      if (matcher) {
        let entries: string[] = [];
        try {
          entries = fs.readdirSync(c.globDir);
        } catch {
          entries = [];
        }
        const matchDot = c.globPattern.startsWith('.');
        for (const name of entries) {
          if (!matchDot && name.startsWith('.')) continue;
          if (!matcher.test(name)) continue;
          const entryAbs = path.join(c.globDir, name);
          const entryGated = await gateBashPathAccess(opts, entryAbs, workingDir, 'read', ctx);
          mergeRiskReasons(approvedReasons, entryGated.approvedReasons);
          if (entryGated.error) {
            log.warn('bash filesystem read scope reject', {
              user_id: maskId(opts.userId),
              path: logPathRef(entryAbs),
              reason: c.reason,
            });
            return {
              result: {
                content: errText(
                  'E_BASH_READ_PATH_OUT_OF_SCOPE',
                  `bash ${c.reason} target is not readable: ${c.raw} -> ${entryAbs}. ${entryGated.error}`,
                ),
                isError: true,
              },
              approvedReasons,
            };
          }
        }
      }
    }
  }
  return { result: null, approvedReasons };
}

/** Optional guidance must not probe or recommend sensitive reads that require
 * approval. Apply the existing policy to both lexical and symlink targets,
 * without opening a permission prompt just to build a hint. */
function bashReadGuidanceNeedsSensitiveApproval(abs: string): boolean {
  return localAccessRequiresSensitiveApproval()
    && (sensitivePathReasons(abs, 'read').length > 0
      || sensitivePathReasons(canonicalizePath(abs), 'read').length > 0);
}

async function guardBashFilesystemTargets(
  opts: LocalToolsOpts,
  input: Record<string, unknown>,
  ctx: ToolContext,
  workingDir: string,
): Promise<BashFilesystemGuardResult> {
  const command = String(input.command ?? '');
  // 命令内字面赋值参与解析：`DIR=<literal>; cat "$DIR/f"` 可验证，不该按
  // "未解析变量"拒绝；变量 RHS（`DIR=$OTHER`）不会进这里。
  const env = {
    ...bashEnvForPathResolution(ctx, workingDir),
    ...collectLiteralShellAssignments(command),
  };
  const approvedReasons: LocalAccessRiskCategory[] = [];
  const mutation = await guardBashPathCandidates(
    opts,
    ctx,
    workingDir,
    collectBashMutationCandidates(command, workingDir, env),
    'write',
  );
  mergeRiskReasons(approvedReasons, mutation.approvedReasons);
  if (mutation.result) return { result: mutation.result, approvedReasons };

  let readGuidance: string | undefined;
  const base = ctx.workingDir && (opts.hostPlatform ?? process.platform) !== 'win32'
    ? literalMarkdownLoopBase(command, workingDir) : null;
  if (base && !bashReadGuidanceNeedsSensitiveApproval(base) && !guardBashScopedPath(opts, base, workingDir, 'read')) {
    try {
      // Checking only a glob's base would miss a matching symlink escape.
      // Guidance must not recommend that route around the dynamic refusal.
      const matches = fs.readdirSync(base).filter(name => !name.startsWith('.') && name.endsWith('.md'));
      if (matches.length && matches.every(name => {
        const abs = path.join(base, name);
        return !guardBashScopedPath(opts, abs, workingDir, 'read') && !bashReadGuidanceNeedsSensitiveApproval(abs);
      })) {
        readGuidance = 'To read the same top-level Markdown files without the per-file echo headers, run:\n'
          + markdownCatCommand(base) + '\n';
      }
    } catch { /* No provable readable base: retain the ordinary refusal. */ }
  }
  const forLoopBindings = (opts.hostPlatform ?? process.platform) !== 'win32'
    ? collectStaticForLoopBindings(command, workingDir, env)
    : undefined;
  const read = await guardBashPathCandidates(
    opts,
    ctx,
    workingDir,
    collectBashReadCandidates(command, workingDir, env, forLoopBindings),
    'read',
    readGuidance,
  );
  mergeRiskReasons(approvedReasons, read.approvedReasons);
  if (read.result) return { result: read.result, approvedReasons };
  return { result: null, approvedReasons };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

function editableFileHash(body: string): string {
  return `sha256:${crypto.createHash('sha256').update(body, 'utf8').digest('hex')}`;
}

function editRecoveryContext(body: string, needle: string, fileHash: string): string {
  const maxChars = 1_200;
  let matchAt = body.indexOf(needle);
  if (matchAt < 0) {
    const candidates = needle
      .split(/\r?\n/)
      .map((part) => part.trim())
      .filter((part) => part.length >= 8)
      .sort((a, b) => b.length - a.length);
    for (const candidate of candidates) {
      matchAt = body.indexOf(candidate.slice(0, 160));
      if (matchAt >= 0) break;
    }
  }
  let start = 0;
  let end = Math.min(body.length, maxChars);
  if (body.length > maxChars && matchAt >= 0) {
    start = Math.max(0, Math.min(body.length - maxChars, matchAt - Math.floor(maxChars / 3)));
    end = Math.min(body.length, start + maxChars);
  }
  const content = body.slice(start, end);
  const omittedTail = end < body.length ? `\n...[${body.length - end} chars omitted]` : '';
  return [
    `<edit-recovery file_hash="${fileHash}" char_start="${start}" char_end="${end}" total_chars="${body.length}">`,
    content + omittedTail,
    '</edit-recovery>',
    `Retry with expected_hash="${fileHash}" and an old_string copied from this current raw context.`,
  ].join('\n');
}

function extractRunSkillRefs(command: string): string[] {
  const out: string[] = [];
  const re = /(?:^|[^\w.-])run-skill\.cjs["']?\s+(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const ref = (m[1] || m[2] || m[3] || '').trim();
    if (ref) out.push(ref);
  }
  return out;
}

function commandMentionsSkillRoot(command: string, uid: string, skillId: string): boolean {
  const unescaped = command.replace(/\\([\\ "'$`])/g, '$1');
  const roots = [
    path.resolve(userSkillsDir(uid), skillId),
    path.resolve(userMarketplaceSkillsDir(uid), skillId),
    path.posix.join('cloud', 'skills', skillId),
    path.posix.join('local', 'marketplace', 'skills', skillId),
  ];
  return roots.some((root) => unescaped.includes(root));
}

function guardDisabledSkillBash(opts: LocalToolsOpts, command: string): string | null {
  const uid = opts.userId;
  if (!uid || !command) return null;

  const hubDisabled = disabledHubSkillIds(uid);
  const disabled = new Set([...readDisabledSets(uid).skills, ...hubDisabled]);
  if (!disabled.size) return null;
  const disabledError = (skillId: string) => hubDisabled.has(skillId)
    ? errText('E_SKILL_HUB_DISABLED', `skill "${skillId}" is disabled by Hub; new use is blocked until Hub restores it.`)
    : errText('E_SKILL_DISABLED', `skill "${skillId}" is disabled for this user; re-enable it before running its workflow.`);

  for (const ref of extractRunSkillRefs(command)) {
    if (disabled.has(ref)) {
      return disabledError(ref);
    }
  }

  for (const skillId of disabled) {
    if (commandMentionsSkillRoot(command, uid, skillId)) {
      return disabledError(skillId);
    }
  }

  return null;
}

/**
 * Reject a command that would execute a skill withheld by the security-receipt
 * check (post-install tampering, or a verdict reached under an older ruleset).
 *
 * Needed because the prompt-side withhold only controls what the model is
 * *told* about. `bin/run-skill.cjs` resolves and executes on its own, so a
 * blocked skill invoked from a remembered id, a stale transcript, or a listing
 * that predates the tamper would still run. This is the execution-side half of
 * the same control; the runner itself stays free of trust logic (it is CJS and
 * would need a second copy of the cross-language tree hash).
 *
 * Matched by id AND by display name, because the runner resolves either
 * (`readSkillDisplayName` in run-skill.cjs) — an id-only check would be
 * bypassable by invoking the skill under its frontmatter `name`.
 *
 * Fails open on any error, matching the load path: a scanner hiccup must not
 * make a working skill unrunnable.
 */
async function guardUntrustedSkillBash(opts: LocalToolsOpts, command: string): Promise<string | null> {
  const uid = opts.userId;
  if (!uid || !command) return null;

  const refs = extractRunSkillRefs(command);
  // A path mention only matters if the command could EXECUTE the skill.
  // Reading a withheld skill's bytes is how a user inspects what changed, and
  // the whole point of withholding is to stop the model acting on the content,
  // not to make it unreadable. Reuse the same audited read-only classifier the
  // protected-root guard uses rather than a second notion of "safe".
  const pathMentionCouldExecute = !bashProtectedRootMentionIsProvablyReadOnly(command);
  if (!refs.length && !pathMentionCouldExecute) return null;

  let specs: Array<{ id: string; name?: string }>;
  let blocked: Set<string>;
  try {
    const registry = await import('./skill-registry');
    specs = await registry.listSkillSpecsForAgentMetadata(uid);
    // `listSkillSpecsForAgentMetadata` is deliberately not trust-filtered (it
    // backs spec writes), which makes it the right source here: we need the
    // full id/name map to resolve what the command names, then ask about trust.
    blocked = await registry.blockedSkillIdsForUser(uid, specs.map((s) => s.id));
  } catch {
    return null;
  }
  if (!blocked.size) return null;

  // Why each blocked id is withheld. The sentence below reaches the user
  // verbatim (the renderer prints a failed tool call's content as
  // `result_preview`), and the model paraphrases it back as the reason — so a
  // single generic sentence made a red-line refusal look like post-install
  // tampering and told the user to reinstall a skill a reinstall cannot fix.
  let details: Map<string, { reason: string | null; rule?: string; level?: string }> = new Map();
  try {
    const registry = await import('./skill-registry');
    details = await registry.blockedSkillDetailsForUser(uid, [...blocked]);
  } catch {
    // Keep the generic sentence rather than failing the guard.
  }

  const nameToId = new Map<string, string>();
  for (const s of specs) {
    if (s.name) nameToId.set(s.name, s.id);
  }

  const withheldSentence = (skillId: string): string => {
    const detail = details.get(skillId);
    if (detail && detail.reason === 'blocked_by_findings') {
      return detail.rule
        ? bashMsg('skill_withheld_findings', {
          skill: skillId,
          rule: detail.rule,
          level: detail.level || '—',
        })
        : bashMsg('skill_withheld_findings_plain', { skill: skillId });
    }
    if (detail && (detail.reason === 'payload_changed' || detail.reason === 'payload_unreadable')) {
      return bashMsg('skill_withheld', { skill: skillId });
    }
    if (detail && detail.reason) {
      return bashMsg('skill_withheld_stale', { skill: skillId });
    }
    return bashMsg('skill_withheld_unknown', { skill: skillId });
  };

  const deny = (skillId: string): string => errText(
    'E_SKILL_WITHHELD',
    // Localized because this string is surfaced to the USER: the renderer shows
    // a failed tool call's content as `result_preview` in the conversation
    // stream. Same reasoning as `bash.error.*` above — the model reads the
    // stable `E_*` code, the human reads the sentence after it.
    withheldSentence(skillId),
  );

  for (const ref of refs) {
    if (blocked.has(ref)) return deny(ref);
    const byName = nameToId.get(ref);
    if (byName && blocked.has(byName)) return deny(byName);
  }

  for (const skillId of blocked) {
    if (pathMentionCouldExecute && commandMentionsSkillRoot(command, uid, skillId)) {
      return deny(skillId);
    }
  }

  return null;
}

function commandStartsNoBrowserAuthLogin(command: string): boolean {
  const normalized = String(command || '').replace(/\s+/g, ' ').trim();
  if (!normalized) return false;
  const startsAuthLogin =
    /\bgcloud\s+auth\s+(?:application-default\s+)?login\b/i.test(normalized)
    || /\bgws\s+auth\s+login\b/i.test(normalized);
  const requestsManualCode =
    /(?:^|\s)--no-launch-browser(?:\s|$|=true\b)/i.test(normalized)
    || /(?:^|\s)--no-browser(?:\s|$|=true\b)/i.test(normalized);
  return startsAuthLogin && requestsManualCode;
}

function guardUnsupportedAuthCodeFlow(command: string): string | null {
  if (!commandStartsNoBrowserAuthLogin(command)) return null;
  return errText(
    'E_INTERACTIVE_AUTH_CODE_UNSUPPORTED',
    'this command starts a one-time browser verification-code flow that cannot be completed reliably through chat. '
    + 'Do not ask the user to paste verification codes into the conversation or keep a background process waiting. '
    + 'Use interactive_cli_start for commands that need live user input, use a browser/callback OAuth flow that completes on its own, '
    + 'use the application-managed connector OAuth flow, or stop and give the user a one-time terminal command to run.',
  );
}

const GOOGLE_CLOUD_SDK_OAUTH_CLIENT_IDS = [
  '32555940559.apps.googleusercontent.com',
  '764086051850-6qr4p6gpi6hn506pt8ejuq83di341hur.apps.googleusercontent.com',
];

const GOOGLE_WORKSPACE_SCOPE_RE =
  /https?:\/\/(?:www\.)?googleapis\.com\/auth\/(?:gmail(?:[.\s/&?]|$)|drive(?:[.\s/&?]|$)|documents(?:[\s/&?]|$)|spreadsheets(?:[\s/&?]|$)|calendar(?:[.\s/&?]|$)|contacts(?:[.\s/&?]|$)|tasks(?:[\s/&?]|$))/i;

function decodedOAuthText(input: string): string {
  const raw = String(input || '');
  let decoded = raw.replace(/\+/g, ' ');
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded).replace(/\+/g, ' ');
      if (next === decoded) break;
      decoded = next;
    } catch {
      break;
    }
  }
  return `${raw}\n${decoded}`;
}

function containsCloudSdkClientWithWorkspaceScope(input: string): boolean {
  const haystack = decodedOAuthText(input);
  return GOOGLE_CLOUD_SDK_OAUTH_CLIENT_IDS.some((clientId) => haystack.includes(clientId))
    && GOOGLE_WORKSPACE_SCOPE_RE.test(haystack);
}

function googleWorkspaceOauthClientScopeMismatchErr(): string {
  return errText(
    'E_GOOGLE_OAUTH_CLIENT_SCOPE_MISMATCH',
    'Google Cloud SDK OAuth client IDs cannot be reused with Gmail, Drive, Docs, Sheets, Calendar, Contacts, or Tasks scopes. '
    + 'Do not synthesize Google OAuth URLs or scripts with Cloud SDK client IDs. Use the application-managed connector OAuth flow or stop and explain that Google Workspace access needs a product-managed Google connector.',
  );
}

function guardGoogleWorkspaceOauthClientMismatchText(input: string): string | null {
  return containsCloudSdkClientWithWorkspaceScope(input)
    ? googleWorkspaceOauthClientScopeMismatchErr()
    : null;
}

function unquoteShellToken(token: string): string {
  const s = String(token || '').trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

function guardGoogleWorkspaceOauthClientMismatchCommand(command: string, cwd?: string): string | null {
  const directErr = guardGoogleWorkspaceOauthClientMismatchText(command);
  if (directErr) return directErr;

  const re = /\b(?:python3?|node|bash|sh|zsh)\s+((?:"[^"]+"|'[^']+'|[^\s;&|]+))/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(command)) !== null) {
    const scriptRef = unquoteShellToken(m[1]);
    if (!scriptRef || scriptRef.startsWith('-')) continue;
    const abs = path.isAbsolute(scriptRef)
      ? scriptRef
      : path.resolve(cwd || process.cwd(), scriptRef);
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const fileErr = guardGoogleWorkspaceOauthClientMismatchText(fs.readFileSync(abs, 'utf8'));
      if (fileErr) return fileErr;
    } catch {
      // Missing/unreadable script paths should fail naturally when the command runs.
    }
  }
  return null;
}

function guardInteractiveNoBrowserAuthFlow(command: string, allowNoBrowserAuth: boolean): string | null {
  if (allowNoBrowserAuth || !commandStartsNoBrowserAuthLogin(command)) return null;
  return errText(
    'E_INTERACTIVE_AUTH_NO_BROWSER_UNSUPPORTED',
    'this interactive command disables the browser OAuth callback flow. Start the same login without --no-browser/--no-launch-browser so the CLI can open the browser and complete after the user authorizes. '
    + 'Do not switch to another OAuth method, ask for codes in chat, or install alternate auth libraries unless the user explicitly asks for a no-browser flow.',
  );
}

function unquotedShellSurface(command: string): string {
  let quote = '';
  let escaped = false;
  let out = '';
  for (const ch of command) {
    if (escaped) {
      out += quote ? ' ' : ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' || (quote === '"' && ch === '`')) {
      escaped = true;
      out += quote ? ' ' : ch;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = '';
      out += ch === '\n' ? '\n' : ' ';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ' ';
      continue;
    }
    out += ch;
  }
  return out;
}

/** Detect commands that are valid POSIX shell but invalid in Windows
 * PowerShell 5.1, the host shell used by the compatibility-named `bash` tool.
 * Keep this conservative: reject only high-confidence syntax mismatches and
 * return rewrite guidance before paying for a real failed process. */
export function windowsPowerShellCompatibilityError(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  if (platform !== 'win32') return null;
  const surface = unquotedShellSurface(String(command || ''));
  const findings: string[] = [];
  if (/&&|\|\|/.test(surface)) findings.push('POSIX &&/|| chaining');
  if (/<<-?\s*[A-Za-z_][A-Za-z0-9_]*/.test(surface)) findings.push('POSIX heredoc');
  if (/(?:^|[;\r\n]\s*)(?:source|export)\b/m.test(surface)) findings.push('source/export');
  if (/(?:^|[;|\r\n]\s*)head(?:\s|$)/m.test(surface)) findings.push('head');
  if (/(?:^|[;|\r\n]\s*)mktemp(?:\s|$)/m.test(surface)) findings.push('mktemp');
  if (/\/dev\/null\b/.test(surface)) findings.push('/dev/null');
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*=[^\s;]+\s+\S/m.test(surface)) findings.push('POSIX inline environment assignment');
  if (!findings.length) return null;
  return errText(
    'E_SHELL_SYNTAX_MISMATCH',
    `host shell is Windows PowerShell, but the command contains ${findings.join(', ')}. `
    + 'Rewrite it as PowerShell before retrying: use `;` for sequencing, `$env:NAME = value` for environment variables, '
    + '`$null` for discarded output, `Select-Object -First N` for head, and a `[System.IO.Path]::GetTempFileName()` or '
    + '`New-Item` temporary path. For a multi-line script, write a `.ps1` file and invoke it with PowerShell.',
  );
}

async function gateShellApproval(
  opts: LocalToolsOpts,
  toolName: ShellApprovalInput['toolName'],
  command: string,
  ctx: ToolContext,
): Promise<{ refusal?: ToolResult; grant?: ShellApprovalGrant }> {
  if (!opts.beforeShellApproval) return {};
  let refusal: ShellApprovalDecision = 'E_ACTION_APPROVAL_UNAVAILABLE';
  try {
    if (ctx.signal?.aborted) refusal = 'E_ACTION_APPROVAL_CANCELLED';
    else {
      refusal = await opts.beforeShellApproval({
        toolName, command, workingDir: path.resolve(ctx.workingDir ?? '.'), signal: ctx.signal,
      });
      if (refusal && typeof refusal === 'object' && refusal.requestId && typeof refusal.record === 'function') {
        return { grant: refusal };
      }
      if (ctx.signal?.aborted) refusal = 'E_ACTION_APPROVAL_CANCELLED';
    }
  } catch {
    // Approval transport failures must never become shell execution or leak inputs.
  }
  if (refusal === null) return {};
  const code = typeof refusal === 'string' && /^E_ACTION_APPROVAL_[A-Z_]+$/.test(refusal) ? refusal : 'E_ACTION_APPROVAL_UNAVAILABLE';
  return { refusal: {
    content: errText(code, 'Receiver approval is required for this shell action. Do not retry or use another tool to work around this decision.'),
    isError: true,
  } };
}

function runWithShellGrant(grant: ShellApprovalGrant | undefined, execute: () => Promise<ToolResult>, ctx: ToolContext): Promise<ToolResult> {
  return grant ? runWithRuntimeActionApprovalGrant(grant, grant.requestId, execute, ctx.signal) : execute();
}

/** Wrapped `bash` tool — identical schema, permission-gated, host-shell wording. */
function createBashTool(opts: LocalToolsOpts): AgentTool {
  const wafBlockedCommands = new Set<string>();
  const windowsShellDescription = process.platform === 'win32'
    ? 'This tool is the host shell (PowerShell on Windows), despite its compatibility name `bash`. ' +
      'Use `$env:NAME` for environment variables, `;` for sequencing, and PowerShell-native ' +
      'pipelines. Do not use POSIX-only `&&`, heredocs, `source`/`export`, `/dev/null`, `head`, ' +
      'or `mktemp`. Invoke a quoted executable with `&`, for example ' +
      '`& "$env:COGSEED_NODE" "$env:COGSEED_PC_DIR/bin/run-skill.cjs" ...`. '
    : '';
  const outputDirDescription = process.platform === 'win32'
    ? 'Use the absolute `$env:COGSEED_OUTPUT_DIR` path for final generated outputs. ' +
      'Complex scripts may append one final output path per line to `$env:COGSEED_OUTPUT_MANIFEST`. '
    : 'Use the absolute `$COGSEED_OUTPUT_DIR` path for final generated outputs. ' +
      'Complex scripts may append one final output path per line to `$COGSEED_OUTPUT_MANIFEST`. ';

  return {
    name: 'bash',
    description:
        'Execute a shell command on the user\'s local machine. Use for installing CLIs, builds, conversions, ' +
        'filesystem inspection, and other host-side work. Runs in the current workspace directory. ' +
        'Files created in the conversation workspace surface as produced-file chips, except those made by ' +
        'download/clone commands (git clone, gh repo clone, curl, wget). ' +
        outputDirDescription +
        windowsShellDescription +
        'Keep scratch/cache files in temp or cache directories. ' +
        'For GUI apps, servers, watchers, or anything you would normally background with `&`, set ' +
        'run_in_background=true: inherited stdout/stderr can otherwise keep the tool waiting.',
    inputSchema: {
      ...(coreBashTool.inputSchema as Record<string, unknown>),
      properties: {
        ...(((coreBashTool.inputSchema as Record<string, unknown>).properties || {}) as Record<string, unknown>),
        allow_browser_runtime_install: {
          type: 'boolean',
          description: 'Set true only when the user explicitly requested installing Playwright/Puppeteer or another browser automation runtime. Leave false for ordinary web research or one-off page actions.',
        },
      },
    },
    async execute(input, ctx) {
      const mode = getLocalExecMode();
      const command = String(input.command ?? '');
      const commandKey = command.trim();
      const skillRefs = opts.onSkillInvoked ? skillReferencesInText(command) : [];
      const withSkillRefs = (result: ToolResult): ToolResult => {
        if (result.isError || !skillRefs.length) return result;
        for (const reference of skillRefs) {
          try { opts.onSkillInvoked?.(reference.skill_id, reference.system, 'bash_path'); }
          catch (err) { log.warn('bash onSkillInvoked callback failed', { error: logErrorRef(err as Error) }); }
        }
        return result;
      };
      const shellMismatch = windowsPowerShellCompatibilityError(command, opts.hostPlatform ?? process.platform);
      if (shellMismatch) {
        log.warn('bash host shell syntax reject', {
          user_id: maskId(opts.userId),
          cid: maskId(opts.cid),
          command_chars: command.length,
        });
        return { content: shellMismatch, isError: true } as ToolResult;
      }
      if (wafBlockedCommands.has(commandKey)) {
        return {
          content: errText(
            'E_BROWSER_WAF_USER_ACTION_REQUIRED',
            'this exact browser automation command already reached an anti-bot/WAF challenge. Do not retry or install another browser runtime. Ask the user to complete the site interaction manually, or use an accessible official source/search result.',
          ),
          isError: true,
        } as ToolResult;
      }
      if (browserRuntimeInstallRequiresExplicitRequest(command)
        && input.allow_browser_runtime_install !== true) {
        return {
          content: errText(
            'E_BROWSER_RUNTIME_INSTALL_REQUIRES_EXPLICIT_USER_REQUEST',
            'do not install Playwright/Puppeteer for ad-hoc browsing or to work around a site challenge. Use web_search/web_fetch or an existing browser capability. Only retry with allow_browser_runtime_install=true when the user explicitly requested browser automation runtime installation.',
          ),
          isError: true,
        } as ToolResult;
      }
      const finalizeBrowserResult = (result: ToolResult): ToolResult => {
        if (!browserAutomationHitWaf(command, String(result.content || ''))) return result;
        if (commandKey) wafBlockedCommands.add(commandKey);
        return {
          content: errText(
            'E_BROWSER_WAF_USER_ACTION_REQUIRED',
            'the browser reached an anti-bot/WAF or human-verification page instead of the requested content. Stop browser retries; ask the user to complete the interaction manually, or use an accessible official source/search result.',
          ),
          isError: true,
        } as ToolResult;
      };
      const finalizeBashResult = (result: ToolResult): ToolResult =>
        withSourceEvidence(command, withSkillRefs(finalizeBrowserResult(result)));
      const protectedMention = protectedRootMentionedByCommand(opts, command);
      if (protectedMention && !bashProtectedRootMentionIsProvablyReadOnly(command)) {
        log.warn('bash protected root reject', {
          user_id: maskId(opts.userId),
          command_chars: command.length,
          root: logPathRef(protectedMention),
        });
        return {
          content: protectedWriteError(protectedMention, protectedMention),
          isError: true,
        };
      }
      const oauthClientMismatchErr = guardGoogleWorkspaceOauthClientMismatchCommand(command, ctx.workingDir);
      if (oauthClientMismatchErr) {
        log.warn('bash google oauth client/scope mismatch reject', {
          user_id: maskId(opts.userId),
          command_chars: command.length,
        });
        return { content: oauthClientMismatchErr, isError: true };
      }
      const disabledSkillErr = guardDisabledSkillBash(opts, command);
      if (disabledSkillErr) {
        log.warn('bash disabled skill reject', {
          user_id: maskId(opts.userId),
          command_chars: command.length,
        });
        return { content: disabledSkillErr, isError: true };
      }
      const untrustedSkillErr = await guardUntrustedSkillBash(opts, command);
      if (untrustedSkillErr) {
        log.warn('bash withheld skill reject', {
          user_id: maskId(opts.userId),
          command_chars: command.length,
        });
        return { content: untrustedSkillErr, isError: true };
      }
      const unsupportedAuthErr = guardUnsupportedAuthCodeFlow(command);
      if (unsupportedAuthErr) {
        log.warn('bash unsupported auth-code flow reject', {
          user_id: maskId(opts.userId),
          command_chars: command.length,
        });
        return { content: unsupportedAuthErr, isError: true };
      }
      const workingDirForGuard = path.resolve(ctx.workingDir ?? '.');
      const cwdDenied = guardBashWorkingDir(opts, workingDirForGuard);
      if (cwdDenied) {
        log.warn('bash reception cwd reject', { user_id: maskId(opts.userId), path: logPathRef(workingDirForGuard) });
        return { content: cwdDenied, isError: true } as ToolResult;
      }
      if (resolveReceptionRoot(opts.receptionRoot).kind !== 'absent') {
        // Static-inspection holes: shell cwd changes / script injection and
        // any background lifetime are unprovable on a trusted reception turn.
        const backgroundDenied = guardBashReceptionBackground(input, command);
        if (backgroundDenied) {
          log.warn('bash reception background reject', {
            user_id: maskId(opts.userId),
            command_chars: command.length,
          });
          return { content: backgroundDenied, isError: true } as ToolResult;
        }
        const unprovableDenied = guardBashReceptionUnprovableForm(command);
        if (unprovableDenied) {
          log.warn('bash reception unprovable form reject', {
            user_id: maskId(opts.userId),
            command_chars: command.length,
          });
          return { content: unprovableDenied, isError: true } as ToolResult;
        }
      }
      const filesystemGate = await guardBashFilesystemTargets(opts, input, ctx, workingDirForGuard);
      if (filesystemGate.result) return filesystemGate.result;
      const shellApproval = await gateShellApproval(opts, 'bash', command, ctx);
      if (shellApproval.refusal) return shellApproval.refusal;
      // Approval modes: classify the command and block on user confirmation
      // when it trips a sensitive category. all_files_auto skips this.
      if (!opts.beforeShellApproval && localAccessRequiresSensitiveApproval(mode) && command.trim()) {
        const base = classifyBashCommand(command);
        const pathApprovalCoveredSensitive = filesystemGate.approvedReasons.includes('sensitive_path');
        const baseReasons = pathApprovalCoveredSensitive
          ? base.reasons.filter((reason) => reason !== 'sensitive_path')
          : base.reasons;
        const reasons = classifyConfiguredBashCommand(command, baseReasons, {
          includePathPatterns: !pathApprovalCoveredSensitive,
        });
        if (reasons.length) {
          const decision = await requestBashDecision({
            uid: opts.userId ?? '',
            cid: opts.cid ?? '',
            agentId: opts.agentId ?? '',
            agentName: opts.agentName ?? opts.agentId ?? '',
            command,
            reasons,
            ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
            onWaiting: permissionWaitProgress(ctx, 'bash'),
          });
          if (decision === 'deny') {
            log.warn('bash risk denied', {
              user_id: maskId(opts.userId),
              cid: maskId(opts.cid),
              agent_id: maskId(opts.agentId),
              command_chars: command.length,
              reasons,
            });
            return {
              content: errText(
                'E_BASH_RISK_DENIED',
                `the user declined to run this command (flagged: ${reasons.join(', ')}). `
                + 'Do not retry the same command or work around the prompt; explain in prose what you intended and ask the user how to proceed.',
              ),
              isError: true,
            };
          }
        }
      }
      // `conv_workspace.ts` intentionally defers materialising the
      // per-conversation workspace dir; bash is a frequent first toucher
      // because `child_process.spawn` fails ENOENT if cwd doesn't exist.
      // Two distinct paths so the rmdir-if-empty cleanup only runs on
      // the cold path (this call is the FIRST to need the dir):
      //
      //   hot path  — `ctx.workingDir` already exists (a prior write_file
      //               or earlier bash call materialised it). Skip mkdir,
      //               skip post-check, just delegate. This is every bash
      //               call from the second one onward in a productive
      //               conversation, and stays zero-overhead.
      //
      //   cold path — `ctx.workingDir` doesn't exist yet. We create it,
      //               run bash, then if the command produced nothing
      //               (`ls` / `cat` / `pwd` / `gh search` / pure python
      //               heredoc returning via stdout) the dir is rmdir'd
      //               so a read-only conversation leaves no footprint.
      //               Best-effort cleanup: any rmdir failure (concurrent
      //               bash on same cwd, ENOTEMPTY, EACCES) is silently
      //               swallowed.
      if (!ctx.workingDir) {
        // A trusted reception shell must run from the confirmed root and go
        // through executeCoreBashWithOutputTracking (strict deny-default
        // sandbox + in-root scratch env). With no cwd there is nothing to
        // prove, so refuse instead of executing from the process cwd.
        if (resolveReceptionRoot(opts.receptionRoot).kind !== 'absent') {
          return {
            content: errText(
              'E_BASH_CWD_OUT_OF_SCOPE',
              'a trusted reception shell has no working directory; refusing instead of executing from the process cwd.',
            ),
            isError: true,
          } as ToolResult;
        }
        return runWithShellGrant(shellApproval.grant, async () => {
          const denied = await opts.beforeUnverifiedAction?.('bash', input);
          if (denied) return denied;
          if (ctx.signal?.aborted) {
            return { content: errText('E_ACTION_APPROVAL_CANCELLED', 'The shell action was cancelled before execution.'), isError: true };
          }
          return finalizeBashResult(translateFixedBashError(await coreBashTool.execute(input, ctx)));
        }, ctx);
      }
      const workingDir = path.resolve(ctx.workingDir);
      if (fs.existsSync(workingDir)) {
        return runWithShellGrant(shellApproval.grant, async () => finalizeBashResult(await executeCoreBashWithOutputTracking(opts, input, ctx, workingDir)), ctx);
      }
      try { fs.mkdirSync(ctx.workingDir, { recursive: true }); }
      catch { /* let spawn produce the canonical error */ }
      try {
        return await runWithShellGrant(shellApproval.grant, async () => finalizeBashResult(await executeCoreBashWithOutputTracking(opts, input, ctx, workingDir)), ctx);
      } finally {
        try {
          if (fs.readdirSync(ctx.workingDir).length === 0) {
            fs.rmdirSync(ctx.workingDir);
          }
        } catch { /* best-effort */ }
      }
    },
  };
}

async function gateInteractiveCliStart(
  opts: LocalToolsOpts,
  command: string,
  settings?: { allowNoBrowserAuth?: boolean; workingDir?: string },
  ctx?: ToolContext,
): Promise<ToolResult | null> {
  const mode = getLocalExecMode();
  const shellMismatch = windowsPowerShellCompatibilityError(command, opts.hostPlatform ?? process.platform);
  if (shellMismatch) return { content: shellMismatch, isError: true };
  const protectedMention = protectedRootMentionedByCommand(opts, command);
  if (protectedMention) {
    log.warn('interactive_cli_start protected root reject', {
      user_id: maskId(opts.userId),
      command_chars: command.length,
      root: logPathRef(protectedMention),
    });
    return {
      content: protectedWriteError(protectedMention, protectedMention),
      isError: true,
    };
  }
  const oauthClientMismatchErr = guardGoogleWorkspaceOauthClientMismatchCommand(command, settings?.workingDir);
  if (oauthClientMismatchErr) {
    log.warn('interactive_cli_start google oauth client/scope mismatch reject', {
      user_id: maskId(opts.userId),
      command_chars: command.length,
    });
    return { content: oauthClientMismatchErr, isError: true };
  }
  const unsupportedNoBrowserAuthErr = guardInteractiveNoBrowserAuthFlow(
    command,
    settings?.allowNoBrowserAuth === true,
  );
  if (unsupportedNoBrowserAuthErr) {
    log.warn('interactive_cli_start unsupported no-browser auth reject', {
      user_id: maskId(opts.userId),
      command_chars: command.length,
    });
    return { content: unsupportedNoBrowserAuthErr, isError: true };
  }
  const disabledSkillErr = guardDisabledSkillBash(opts, command);
  if (disabledSkillErr) {
    log.warn('interactive_cli_start disabled skill reject', {
      user_id: maskId(opts.userId),
      command_chars: command.length,
    });
    return { content: disabledSkillErr, isError: true };
  }
  const untrustedSkillErr = await guardUntrustedSkillBash(opts, command);
  if (untrustedSkillErr) {
    log.warn('interactive_cli_start withheld skill reject', {
      user_id: maskId(opts.userId),
      command_chars: command.length,
    });
    return { content: untrustedSkillErr, isError: true };
  }
  if (!opts.beforeShellApproval && localAccessRequiresSensitiveApproval(mode) && command.trim()) {
    const base = classifyBashCommand(command);
    const reasons = classifyConfiguredBashCommand(command, base.reasons);
    if (reasons.length) {
      const decision = await requestBashDecision({
        uid: opts.userId ?? '',
        cid: opts.cid ?? '',
        agentId: opts.agentId ?? '',
            agentName: opts.agentName ?? opts.agentId ?? '',
            command,
            reasons,
            ...(opts.permissionMode ? { permissionMode: opts.permissionMode } : {}),
            onWaiting: permissionWaitProgress(ctx, 'interactive_cli_start'),
          });
      if (decision === 'deny') {
        log.warn('interactive_cli_start risk denied', {
          user_id: maskId(opts.userId),
          cid: maskId(opts.cid),
          agent_id: maskId(opts.agentId),
          command_chars: command.length,
          reasons,
        });
        return {
          content: errText(
            'E_BASH_RISK_DENIED',
            `the user declined to run this interactive command (flagged: ${reasons.join(', ')}). `
            + 'Do not retry the same command or work around the prompt; explain in prose what you intended and ask the user how to proceed.',
          ),
          isError: true,
        };
      }
    }
  }
  return null;
}

function jsonToolResult(value: unknown): ToolResult {
  return { content: JSON.stringify(value, null, 2) };
}

function interactiveCliUserActionState(view: InteractiveCliSessionView): {
  userActionRequired: boolean;
  reason?: string;
  nextStep: string;
} {
  if (view.status !== 'running') {
    return {
      userActionRequired: false,
      nextStep:
        view.status === 'error'
          ? 'The interactive command ended with an error before user input was needed. Explain the problem and next step to the user in prose; do not wait for input in the panel.'
          : 'The interactive command already finished. Continue the task or summarize the result to the user.',
    };
  }

  const output = String(view.output || '');
  const urls = Array.isArray(view.urls) ? view.urls.join('\n') : '';
  const authBrowser =
    /browser has been opened|opened to visit|complete the sign-in prompts|accounts\.google\.com\/o\/oauth2|redirect_uri=http/i.test(output)
    || /accounts\.google\.com\/o\/oauth2|redirect_uri=http|code_challenge=/i.test(urls);
  if (authBrowser) {
    return {
      userActionRequired: true,
      reason: 'browser_auth',
      nextStep:
        'The CLI has already opened or shown the browser authorization page. Stop tool use now. Do not call open/xdg-open/start, do not restart or close this auth command, do not check auth status, do not install alternate auth libraries, and do not switch to another OAuth method such as ADC or Python OAuth. Tell the user to finish authorization in the browser; continue only after the user replies, cancels, or the session exits.',
    };
  }
  if (view.prompt_kind) {
    return {
      userActionRequired: true,
      reason: view.prompt_kind,
      nextStep:
        'The CLI is waiting for user input. Stop tool use now and ask the user to enter the requested value in the interactive CLI panel, not in chat. Do not close this command, retry with another auth method, or install alternate auth libraries while it is waiting. Continue only after the user replies, cancels, or the session output changes.',
    };
  }
  return {
    userActionRequired: false,
    nextStep:
      'Use interactive_cli_read only after meaningful progress is expected, such as after waiting or after the user has acted. Do not repeat identical reads in a tight loop.',
  };
}

function interactiveCliToolPayload(view: InteractiveCliSessionView): Record<string, unknown> {
  const state = interactiveCliUserActionState(view);
  return {
    session_id: view.session_id,
    ...(view.purpose ? { purpose: view.purpose } : {}),
    status: view.status,
    ...(view.status !== 'running' ? { exit_code: view.exit_code ?? null } : {}),
    output: view.output,
    urls: view.urls,
    ...(view.prompt_kind ? { prompt_kind: view.prompt_kind } : {}),
    ...(typeof view.sensitive_hint === 'boolean' ? { sensitive_hint: view.sensitive_hint } : {}),
    user_action_required: state.userActionRequired,
    agent_should_stop: state.userActionRequired,
    ...(state.reason ? { user_action_reason: state.reason } : {}),
    next_step: state.nextStep,
  };
}

function createInteractiveCliStartTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'interactive_cli_start',
    description:
      'Start a local CLI command that needs live user stdin, such as OAuth/device-code login, password prompts, confirmations, or setup wizards. Use bash for one-shot commands, --help, validation, and installs. Tell users to enter secrets/codes in the interactive CLI panel, not chat. Avoid full-screen TUI programs.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Shell command to start in the conversation workspace. Required.',
        },
        max_lifetime_ms: {
          type: 'number',
          description: 'Optional maximum session lifetime. Defaults to 30 minutes; values below 10 minutes are raised to 10 minutes; hard cap is 2 hours.',
        },
        purpose: {
          type: 'string',
          description: 'Short user-facing title for the interactive panel. Do not put the raw command here.',
        },
        allow_no_browser_auth: {
          type: 'boolean',
          description: 'Only set true when the user explicitly says browser OAuth cannot be used. Otherwise OAuth login commands with --no-browser/--no-launch-browser are rejected.',
        },
      },
      required: ['command'],
    },
    async execute(input, ctx) {
      const command = String(input.command ?? '').trim();
      if (!command) return { content: errText('E_BAD_INPUT', '`command` is required'), isError: true };
      const reception = resolveReceptionRoot(opts.receptionRoot);
      if (reception.kind === 'unavailable') return { content: reception.error, isError: true };
      if (reception.kind === 'root') {
        // A live session outlives the one-shot receiver approval and has no
        // proven execution root; a reception turn must use `bash` instead.
        return {
          content: errText(
            'E_RECEPTION_TOOL_UNAVAILABLE',
            'interactive_cli_start is unavailable during a trusted reception turn. Use bash with the receiver per-action approval, inside the confirmed root.',
          ),
          isError: true,
        };
      }
      const workingDir = path.resolve(ctx.workingDir ?? '.');
      const gate = await gateInteractiveCliStart(opts, command, {
        allowNoBrowserAuth: input.allow_no_browser_auth === true,
        workingDir,
      }, ctx);
      if (gate) return gate;
      if (opts.beforeShellApproval) {
        const filesystemGate = await guardBashFilesystemTargets(opts, { ...input, command }, ctx, workingDir);
        if (filesystemGate.result) return filesystemGate.result;
      }
      const shellApproval = await gateShellApproval(opts, 'interactive_cli_start', command, ctx);
      if (shellApproval.refusal) return shellApproval.refusal;
      return runWithShellGrant(shellApproval.grant, async () => {
        try { fs.mkdirSync(workingDir, { recursive: true }); }
        catch { /* spawn will report the canonical error */ }
        const denied = await opts.beforeUnverifiedAction?.('interactive_cli_start', input);
        if (denied) return denied;
        if (ctx.signal?.aborted) {
          return { content: errText('E_ACTION_APPROVAL_CANCELLED', 'The shell action was cancelled before execution.'), isError: true };
        }
        const view = startInteractiveCliSession({
          uid: opts.userId ?? '',
          cid: opts.cid,
          agentId: opts.agentId,
          agentName: opts.agentName ?? opts.agentId,
          purpose: typeof input.purpose === 'string' ? input.purpose : undefined,
          command,
          cwd: workingDir,
          sandboxEnv: (ctx.state.sandboxEnv ?? {}) as Record<string, string>,
          maxLifetimeMs: Number(input.max_lifetime_ms),
        });
        await new Promise((resolve) => setTimeout(resolve, 250));
        const latest = readInteractiveCliSession(opts.userId ?? '', view.session_id);
        if (latest.status !== 'running') {
          const result = interactiveCliToolPayload(latest);
          return {
            content: JSON.stringify(result, null, 2),
            isError: latest.status === 'error',
          };
        }
        return jsonToolResult(interactiveCliToolPayload(latest));
      }, ctx);
    },
  };
}

function createInteractiveCliReadTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'interactive_cli_read',
    description:
      'Read the current status and recent output of an interactive CLI session started with interactive_cli_start. ' +
      'Use this after waiting or after the user has entered input in the interactive CLI panel.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session id returned by interactive_cli_start.' },
      },
      required: ['session_id'],
    },
    async execute(input) {
      if (!getLocalExecGranted()) return deniedResult();
      const sessionId = String(input.session_id ?? '').trim();
      if (!sessionId) return { content: errText('E_BAD_INPUT', '`session_id` is required'), isError: true };
      try {
        return jsonToolResult(interactiveCliToolPayload(readInteractiveCliSession(opts.userId ?? '', sessionId)));
      } catch (err) {
        return { content: errText('E_INTERACTIVE_CLI', (err as Error).message), isError: true };
      }
    },
  };
}

function createInteractiveCliSendTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'interactive_cli_send',
    description:
      'Send non-secret input to an interactive CLI session stdin. ' +
      'Use for agent-known responses such as y/n, menu choices, or pressing Enter. ' +
      'Do not use this for OAuth authorization codes, passwords, tokens, API keys, or other user secrets; ask the user to type those in the interactive CLI panel instead.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session id returned by interactive_cli_start.' },
        input: { type: 'string', description: 'Input to send to stdin.' },
        add_newline: { type: 'boolean', description: 'Default true. Append a newline after input.' },
      },
      required: ['session_id', 'input'],
    },
    async execute(input) {
      if (!getLocalExecGranted()) return deniedResult();
      if (opts.beforeShellApproval) {
        // Starting a shell does not authorize later commands sent through stdin.
        return {
          content: errText('E_ACTION_APPROVAL_REQUIRED', 'Interactive stdin is unavailable during reception. Use a separate shell action with receiver approval; do not work around this restriction.'),
          isError: true,
        };
      }
      const sessionId = String(input.session_id ?? '').trim();
      if (!sessionId) return { content: errText('E_BAD_INPUT', '`session_id` is required'), isError: true };
      try {
        const denied = await opts.beforeUnverifiedAction?.('interactive_cli_send', input);
        if (denied) return denied;
        const view = sendInteractiveCliInput(opts.userId ?? '', sessionId, String(input.input ?? ''), {
          addNewline: input.add_newline !== false,
          sensitive: false,
        });
        return jsonToolResult({ session_id: view.session_id, status: view.status, sent: true });
      } catch (err) {
        return { content: errText('E_INTERACTIVE_CLI', (err as Error).message), isError: true };
      }
    },
  };
}

function createInteractiveCliCloseTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'interactive_cli_close',
    description:
      'Close an interactive CLI session and terminate its process tree. Use when setup is done, the command is stuck, or the user cancels. ' +
      'Do not close a session that is waiting for browser authorization or user input unless the user explicitly cancels; in that case set force=true and provide a brief reason.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Session id returned by interactive_cli_start.' },
        force: {
          type: 'boolean',
          description: 'Required to close a running session that is currently waiting for user action. Use only after explicit user cancellation or test cleanup.',
        },
        reason: {
          type: 'string',
          description: 'Brief reason for forcing close, for example "user cancelled authorization".',
        },
      },
      required: ['session_id'],
    },
    async execute(input) {
      if (!getLocalExecGranted()) return deniedResult();
      const sessionId = String(input.session_id ?? '').trim();
      if (!sessionId) return { content: errText('E_BAD_INPUT', '`session_id` is required'), isError: true };
      try {
        const current = readInteractiveCliSession(opts.userId ?? '', sessionId);
        const state = interactiveCliUserActionState(current);
        if (current.status === 'running' && state.userActionRequired && input.force !== true) {
          return {
            content: errText(
              'E_INTERACTIVE_CLI_WAITING_FOR_USER',
              'this interactive CLI session is waiting for the user. Do not close, restart, poll, or switch to another auth method before the user acts. '
              + 'Only close it with force=true after the user explicitly cancels.',
            ),
            isError: true,
          };
        }
        if (input.force === true) {
          const reason = String(input.reason || '').replace(/\s+/g, ' ').trim();
          log.info('interactive_cli_close force requested', {
            user_id: maskId(opts.userId),
            session_id: maskId(sessionId),
            reason_chars: reason.length,
          });
        }
        return jsonToolResult(interactiveCliToolPayload(closeInteractiveCliSession(opts.userId ?? '', sessionId)));
      } catch (err) {
        return { content: errText('E_INTERACTIVE_CLI', (err as Error).message), isError: true };
      }
    },
  };
}

/** Wrapped `write_file` tool — uniquify-on-collision + onFileWritten emit. */
function createWriteFileTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'write_file',
    description:
      'Write a kept workspace artifact such as source, notes, markdown, or CSV. Creates parents. On collision with a file not written by you this turn, the basename is auto-suffixed and reported in <file-renamed>; use that final path afterward.',
    inputSchema: coreWriteFileTool.inputSchema,
    async execute(input, ctx) {
      if (!getLocalExecGranted()) return deniedResult();
      const oauthClientMismatchErr = guardGoogleWorkspaceOauthClientMismatchText(String(input.content ?? ''));
      if (oauthClientMismatchErr) {
        log.warn('write_file google oauth client/scope mismatch reject', { user_id: maskId(opts.userId) });
        return { content: oauthClientMismatchErr, isError: true };
      }
      const inputPath = String(input.path ?? '');
      if (!inputPath) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const inputAbs = resolveAbs(ctx, inputPath);
      const scopeErr = await gateEditPath(opts, inputAbs, ctx);
      if (scopeErr) {
        log.warn('write_file scope reject', { user_id: maskId(opts.userId), path: logPathRef(inputAbs) });
        return { content: scopeErr, isError: true };
      }
      const { finalPath, renamed } = await uniquifyPath(inputAbs, isMineFor(opts));
      // uniquifyPath can rewrite the target; re-check the canonical target before
      // it is shown to the receiver in an approval prompt.
      const rewrittenScopeErr = guardEditPath(opts, finalPath);
      if (rewrittenScopeErr) {
        log.warn('write_file rewritten target scope reject', { user_id: maskId(opts.userId), path: logPathRef(finalPath) });
        return { content: rewrittenScopeErr, isError: true };
      }
      if (opts.beforeWriteApproval) {
        const refusal = await opts.beforeWriteApproval({
          toolName: 'write_file',
          path: finalPath,
          content: String(input.content ?? ''),
        });
        if (refusal) {
          log.info('write_file not approved by the receiver', { user_id: maskId(opts.userId), code: refusal });
          return { content: errText(refusal, `${finalPath}: 这次写操作没有得到接收方批准，未执行`), isError: true };
        }
      }
      // Approval answers "who agreed", not "where": the path may have been
      // swapped for a symlink pointing outside the root while the receiver was
      // deciding. Re-verify the canonical target immediately before writing.
      const approvedScopeErr = guardEditPath(opts, finalPath);
      if (approvedScopeErr) {
        log.warn('write_file scope changed during approval', { user_id: maskId(opts.userId), path: logPathRef(finalPath) });
        return { content: approvedScopeErr, isError: true };
      }
      const rewritten = finalPath !== inputAbs
        ? { ...input, path: finalPath }
        : input;
      const checkedMarkdown = !!opts.beforeMarkdownWrite && ['.md', '.markdown'].includes(path.extname(finalPath).toLowerCase());
      const accessSnapshot = checkedMarkdown ? markdownAccessSnapshot(opts, finalPath) : undefined;
      let writeSnapshot: string | undefined;
      if (checkedMarkdown) {
        try { writeSnapshot = markdownWriteSnapshot(finalPath); }
        catch { return { content: errText('E_STALE', 'The file could not be checked before writing; read it again before retrying.'), isError: true }; }
      }
      const preflight = await markdownWritePreflight(opts, 'write_file', finalPath, String(input.content ?? ''));
      if (preflight) return preflight;
      let result: ToolResult;
      if (checkedMarkdown) {
        // Avoid an additional async filesystem window after the host rule
        // check; a new path is also created exclusively to protect late files.
        try {
          const accessChanged = markdownAccessChanged(opts, finalPath, accessSnapshot!);
          if (accessChanged) return accessChanged;
          if (markdownWriteSnapshot(finalPath) !== writeSnapshot) {
            return { content: errText('E_STALE', 'The file changed during the rule check; the write was not performed.'), isError: true };
          }
          fs.mkdirSync(path.dirname(finalPath), { recursive: true });
          fs.writeFileSync(finalPath, String(input.content ?? ''), { encoding: 'utf8', flag: writeSnapshot === 'absent' ? 'wx' : 'w' });
          result = { content: `File written: ${finalPath}` };
        } catch (error) {
          result = { content: `Error writing file: ${(error as Error).message}`, isError: true };
        }
      } else {
        result = await coreWriteFileTool.execute(rewritten, ctx);
      }
      if (!result.isError) {
        // Stamp the just-written bytes so a follow-up edit_file accepts an edit
        // without an intervening read_file (the model already knows the content
        // it wrote), and so OCC compares against this write, not a stale read.
        recordRead(ctx, finalPath);
      }
      if (!result.isError && opts.onFileWritten) {
        try {
          await opts.onFileWritten(finalPath);
        } catch (err) {
          log.warn('onFileWritten callback failed', { error: logErrorRef(err) });
        }
      }
      if (!result.isError && renamed) {
        return {
          ...result,
          content: `${result.content ?? ''}${renderRenameSignal(inputAbs, finalPath)}`,
        };
      }
      return result;
    },
  };
}

/** Wrapped `edit_file` tool — in-place string replacement on existing text files.
 *  Sandbox-checked, permission-gated, no uniquify (semantics is "modify in place").
 *  Non-text and extracted kinds are rejected. */
function createEditFileTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'edit_file',
    description:
      'Replace old_string with new_string in an existing text file. Prefer this for targeted edits; use write_file to create files. old_string must match raw file text (not read_file line-number prefixes) and be unique unless replace_all=true. Pass read_file\'s file_hash as expected_hash for explicit optimistic concurrency. E_NOT_READ/E_STALE/E_NO_MATCH return bounded current context and a fresh hash for one safe retry. Cannot edit PDF/Office/image sources in place.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or workspace-relative path to an existing file.' },
        old_string: { type: 'string', description: 'Exact text to find. Must be unique unless replace_all=true.' },
        new_string: { type: 'string', description: 'Replacement text. May be empty.' },
        replace_all: { type: 'boolean', description: 'Default false. When true, every occurrence of old_string is replaced.' },
        expected_hash: {
          type: 'string',
          description: 'Optional sha256 file_hash returned by read_file or a prior edit recovery response.',
          pattern: '^sha256:[a-f0-9]{64}$',
        },
      },
      required: ['path', 'old_string', 'new_string'],
    },
    async execute(input, ctx) {
      if (!getLocalExecGranted()) return deniedResult();

      const rawPath = String(input.path ?? '');
      if (!rawPath) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const oldStr = typeof input.old_string === 'string' ? input.old_string : null;
      const newStr = typeof input.new_string === 'string' ? input.new_string : null;
      if (oldStr === null || newStr === null) {
        return { content: errText('E_BAD_INPUT', '`old_string` and `new_string` are both required strings'), isError: true };
      }
      if (oldStr.length === 0) {
        return { content: errText('E_BAD_INPUT', '`old_string` must be non-empty'), isError: true };
      }
      if (oldStr === newStr) {
        return { content: errText('E_BAD_INPUT', '`old_string` and `new_string` are identical — no-op rejected'), isError: true };
      }
      const replaceAll = input.replace_all === true;
      const expectedHash = typeof input.expected_hash === 'string' ? input.expected_hash.trim() : '';
      if (expectedHash && !/^sha256:[a-f0-9]{64}$/.test(expectedHash)) {
        return { content: errText('E_BAD_INPUT', '`expected_hash` must be a lowercase sha256:<64 hex> file hash'), isError: true };
      }

      const abs = resolveAbs(ctx, rawPath);
      const scopeErr = await gateEditPath(opts, abs, ctx);
      if (scopeErr) {
        log.warn('edit_file scope reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: scopeErr, isError: true };
      }
      if (opts.beforeWriteApproval) {
        const refusal = await opts.beforeWriteApproval({
          toolName: 'edit_file',
          path: abs,
          content: String(input.new_string ?? ''),
        });
        if (refusal) {
          log.info('edit_file not approved by the receiver', { user_id: maskId(opts.userId), code: refusal });
          return { content: errText(refusal, `${abs}: 这次修改没有得到接收方批准，未执行`), isError: true };
        }
      }
      // Re-verify after the approval wait: the file may have been replaced by a
      // symlink pointing outside the confirmed root while the receiver decided.
      const afterApprovalScopeErr = guardEditPath(opts, abs);
      if (afterApprovalScopeErr) {
        log.warn('edit_file scope changed during approval', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: afterApprovalScopeErr, isError: true };
      }

      // Serialize the read-modify-write per file: parallel workers share this
      // process + filesystem, so two concurrent edits of the same file must not
      // interleave stat→read→write (lost update). Distinct files never contend.
      const release = await fileEditLock(abs).acquire();
      try {
        // The lock wait is a second window; re-check the canonical target after
        // acquiring it so a swap during the wait cannot follow the link.
        const afterLockScopeErr = guardEditPath(opts, abs);
        if (afterLockScopeErr) {
          log.warn('edit_file scope changed during lock wait', { user_id: maskId(opts.userId), path: logPathRef(abs) });
          return { content: afterLockScopeErr, isError: true };
        }
        let st: fs.Stats;
        try { st = fs.statSync(abs); }
        catch (err) {
          log.warn('edit_file not found', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return {
            content: errText('E_NOT_FOUND', `${abs}: file does not exist (use write_file to create new files)`),
            isError: true,
          };
        }
        if (!st.isFile()) {
          return { content: errText('E_NOT_FOUND', `${abs}: not a regular file`), isError: true };
        }

        const kind = kindOf(abs);
        if (kind !== 'text') {
          return {
            content: errText(
              'E_NOT_EDITABLE',
              `${abs}: kind=${kind} is not editable in place (extracted format). Use write_file to overwrite the file if you really need to.`,
            ),
            isError: true,
          };
        }

        let body: string;
        try { body = fs.readFileSync(abs, 'utf8'); }
        catch (err) {
          const msg = (err as Error).message;
          log.warn('edit_file read failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return { content: errText('E_EDIT_FAILED', `${abs}: read failed: ${msg}`), isError: true };
        }
        const currentHash = editableFileHash(body);

        // Read-before-edit + OCC: a run-scoped baseline or an explicit hash
        // must identify the exact bytes being edited. A rejected attempt
        // refreshes the baseline and returns bounded current context, so the
        // next attempt can recover without another tool round.
        const block = checkEditFreshness(ctx, abs, st, {
          ...(expectedHash ? { expectedHash } : {}),
          currentHash,
        });
        if (block) {
          recordRead(ctx, abs, st, currentHash);
          log.warn('edit_file freshness reject', { user_id: maskId(opts.userId), path: logPathRef(abs), code: block.code });
          return {
            content: `${errText(block.code, block.msg)}\n${editRecoveryContext(body, oldStr, currentHash)}`,
            isError: true,
          };
        }

        const count = countOccurrences(body, oldStr);
        if (count === 0) {
          recordRead(ctx, abs, st, currentHash);
          return {
            content: `${errText('E_NO_MATCH', `${abs}: \`old_string\` not found in the current file`)}\n${editRecoveryContext(body, oldStr, currentHash)}`,
            isError: true,
          };
        }
        if (count > 1 && !replaceAll) {
          return {
            content: errText(
              'E_MULTIPLE_MATCHES',
              `${abs}: \`old_string\` matches ${count} occurrences. Provide more surrounding context to make it unique, or set replace_all=true.`,
            ),
            isError: true,
          };
        }

        const next = replaceAll ? body.split(oldStr).join(newStr) : body.replace(oldStr, newStr);
        const oauthClientMismatchErr = guardGoogleWorkspaceOauthClientMismatchText(next);
        if (oauthClientMismatchErr) {
          log.warn('edit_file google oauth client/scope mismatch reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
          return { content: oauthClientMismatchErr, isError: true };
        }

        const checkedMarkdown = !!opts.beforeMarkdownWrite && ['.md', '.markdown'].includes(path.extname(abs).toLowerCase());
        const accessSnapshot = checkedMarkdown ? markdownAccessSnapshot(opts, abs) : undefined;
        const preflight = await markdownWritePreflight(opts, 'edit_file', abs, next);
        if (preflight) return preflight;
        // The async rule check can yield to an external editor. Our per-file
        // mutex serializes app callers only, so verify the exact bytes again
        // before committing the replacement.
        if (checkedMarkdown) {
          const accessChanged = markdownAccessChanged(opts, abs, accessSnapshot!);
          if (accessChanged) return accessChanged;
          let freshBody: string;
          try { freshBody = fs.readFileSync(abs, 'utf8'); }
          catch { return { content: errText('E_STALE', 'The file changed or disappeared during the rule check; read it again before retrying.'), isError: true }; }
          const freshHash = editableFileHash(freshBody);
          if (freshHash !== currentHash) {
            recordRead(ctx, abs, undefined, freshHash);
            return { content: `${errText('E_STALE', 'The file changed during the rule check; the edit was not written.')}\n${editRecoveryContext(freshBody, oldStr, freshHash)}`, isError: true };
          }
        }

        try {
          fs.writeFileSync(abs, next, 'utf8');
        } catch (err) {
          const msg = (err as Error).message;
          log.warn('edit_file write failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return { content: errText('E_EDIT_FAILED', `${abs}: write failed: ${msg}`), isError: true };
        }

        // Refresh the baseline to the post-edit bytes so a follow-up edit in a
        // later round doesn't trip OCC on this same intended change.
        const nextHash = editableFileHash(next);
        recordRead(ctx, abs, undefined, nextHash);

        const replaced = replaceAll ? count : 1;
        log.info('edit_file applied', { user_id: maskId(opts.userId), path: logPathRef(abs), replaced });

        if (opts.onFileWritten) {
          try { await opts.onFileWritten(abs); }
          catch (err) { log.warn('onFileWritten callback failed', { error: logErrorRef(err) }); }
        }

        return {
          content: `<file path="${abs}" edited="${replaced}" kind="${kind}" file_hash="${nextHash}"/>`,
        };
      } finally {
        release();
      }
    },
  };
}

/** Declare the complete user-facing deliverable set for the current turn.
 * This tool does not read or write files. The group-chat owner validates each
 * normalized path against files actually written during the active turn. */
function createPublishOutputsTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'publish_outputs',
    description:
      'Declare the complete final deliverable list for this turn after all file generation is finished. ' +
      'Include every file the user should see in the message footer; exclude source assets, previews, caches, logs, and other working files. ' +
      'Use an empty paths list when this turn created only working files and has no user-facing file deliverable. ' +
      'Only files actually written in this turn are accepted. A later call replaces the earlier declaration.',
    inputSchema: {
      type: 'object',
      properties: {
        paths: {
          type: 'array',
          items: { type: 'string' },
          maxItems: 50,
          description: 'Complete list of final file paths, absolute or relative to $working_dir; empty means no file deliverable.',
        },
      },
      required: ['paths'],
    },
    async execute(input, ctx) {
      if (!input || !Array.isArray(input.paths)) {
        return { content: errText('E_BAD_INPUT', '`paths` must be an array'), isError: true };
      }
      const rawPaths = input.paths;
      const normalized: string[] = [];
      const seen = new Set<string>();
      for (const raw of rawPaths.slice(0, 50)) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        const abs = resolveAbs(ctx, raw.trim());
        if (seen.has(abs)) continue;
        seen.add(abs);
        normalized.push(abs);
      }
      if (rawPaths.length > 0 && normalized.length === 0) {
        return { content: errText('E_BAD_INPUT', '`paths` must be empty or contain valid file paths'), isError: true };
      }
      if (!opts.onOutputsPublished) {
        return { content: errText('E_OUTPUT_PUBLICATION_UNAVAILABLE', 'this conversation cannot publish file outputs'), isError: true };
      }
      try {
        const accepted = await opts.onOutputsPublished(normalized);
        const acceptedSet = new Set(Array.isArray(accepted) ? accepted.map((p) => path.resolve(p)) : []);
        const acceptedCount = normalized.filter((p) => acceptedSet.has(p)).length;
        if (normalized.length > 0 && !acceptedCount) {
          return {
            content: errText(
              'E_OUTPUT_NOT_PRODUCED',
              'none of the requested paths were written in this turn; publish only successful current-turn outputs',
            ),
            isError: true,
          };
        }
        return {
          content: JSON.stringify({ published: acceptedCount, requested: normalized.length }),
        };
      } catch (err) {
        return {
          content: errText('E_OUTPUT_PUBLICATION_FAILED', (err as Error).message || String(err)),
          isError: true,
        };
      }
    },
  };
}

/** `markdown_to_pdf` — zero-dependency built-in channel. */
function createMarkdownToPdfTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'markdown_to_pdf',
    description:
        'Render Markdown to a PDF at `path`. ' +
        'Supports headings, emphasis, inline/fenced code, ordered and unordered lists, rules, and links. ' +
        'For tables or custom styling, build HTML and call `html_to_pdf` instead. No external tools needed. ' +
        'A target you did not write earlier this turn is suffixed (`-2`, `-3`, ...) instead of clobbered; ' +
        'the rename appears in a `<file-renamed>` block.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output PDF path (absolute or relative to the workspace).' },
        markdown: { type: 'string', description: 'Markdown source text.' },
        title: { type: 'string', description: 'Optional document title (shown in the PDF metadata).' },
        pageSize: { type: 'string', description: 'A4 | A3 | Letter | Legal | Tabloid. Default: A4.' },
        landscape: { type: 'boolean', description: 'Default: false.' },
      },
      required: ['path', 'markdown'],
    },
    async execute(input, ctx) {
      if (!getLocalExecGranted()) return deniedResult();
      const rawPath = String(input.path ?? '');
      if (!rawPath) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const inputAbs = resolveAbs(ctx, rawPath);
      const scopeErr = await gateEditPath(opts, inputAbs, ctx);
      if (scopeErr) {
        log.warn('markdown_to_pdf scope reject', { user_id: maskId(opts.userId), path: logPathRef(inputAbs) });
        return { content: scopeErr, isError: true };
      }
      const { finalPath, renamed } = await uniquifyPath(inputAbs, isMineFor(opts));
      if (finalPath !== inputAbs) {
        const finalScopeErr = await gateEditPath(opts, finalPath, ctx);
        if (finalScopeErr) {
          log.warn('markdown_to_pdf final scope reject', { user_id: maskId(opts.userId), path: logPathRef(finalPath) });
          return { content: finalScopeErr, isError: true };
        }
      }
      try {
        const footerText = producedDocumentFooterText({ userId: opts.userId, cid: opts.cid, source: 'markdown_to_pdf' });
        await markdownToPdf(String(input.markdown ?? ''), finalPath, {
          signal: ctx.signal,
          beginAtomicCommit: ctx.beginAtomicCommit,
          ...(typeof input.title === 'string' ? { title: input.title } : {}),
          ...(typeof input.pageSize === 'string' ? { pageSize: input.pageSize as any } : {}),
          ...(typeof input.landscape === 'boolean' ? { landscape: input.landscape } : {}),
          ...(footerText ? { footerText } : {}),
        });
        if (opts.onFileWritten) await opts.onFileWritten(finalPath);
        const base = `PDF written: ${finalPath}`;
        return { content: renamed ? `${base}${renderRenameSignal(inputAbs, finalPath)}` : base };
      } catch (err) {
        return { content: `Error generating PDF: ${(err as Error).message}`, isError: true };
      }
    },
  };
}

/** `html_to_pdf` — escape hatch for hand-crafted HTML (tables, custom CSS, etc.). */
function createHtmlToPdfTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'html_to_pdf',
    description:
      'Render an HTML document to a PDF file at the given path. ' +
      'Use this when you need tables, custom styling, or layout beyond what `markdown_to_pdf` supports. ' +
      'The input should be a complete HTML document including <html>, <head>, and <body> tags. ' +
      'If the target path already exists and was not written by you earlier in this turn, ' +
      'the basename is automatically suffixed (`-2 / -3 / ...`) to avoid clobbering, and ' +
      'the rename is surfaced in a `<file-renamed>` block in the tool result.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Output PDF path (absolute or relative to the workspace).' },
        html: { type: 'string', description: 'Complete HTML document source.' },
        pageSize: { type: 'string', description: 'A4 | A3 | Letter | Legal | Tabloid. Default: A4.' },
        landscape: { type: 'boolean', description: 'Default: false.' },
      },
      required: ['path', 'html'],
    },
    async execute(input, ctx) {
      if (!getLocalExecGranted()) return deniedResult();
      const rawPath = String(input.path ?? '');
      if (!rawPath) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const inputAbs = resolveAbs(ctx, rawPath);
      const scopeErr = await gateEditPath(opts, inputAbs, ctx);
      if (scopeErr) {
        log.warn('html_to_pdf scope reject', { user_id: maskId(opts.userId), path: logPathRef(inputAbs) });
        return { content: scopeErr, isError: true };
      }
      const { finalPath, renamed } = await uniquifyPath(inputAbs, isMineFor(opts));
      if (finalPath !== inputAbs) {
        const finalScopeErr = await gateEditPath(opts, finalPath, ctx);
        if (finalScopeErr) {
          log.warn('html_to_pdf final scope reject', { user_id: maskId(opts.userId), path: logPathRef(finalPath) });
          return { content: finalScopeErr, isError: true };
        }
      }
      try {
        const footerText = producedDocumentFooterText({ userId: opts.userId, cid: opts.cid, source: 'html_to_pdf' });
        await htmlToPdf(String(input.html ?? ''), finalPath, {
          signal: ctx.signal,
          beginAtomicCommit: ctx.beginAtomicCommit,
          ...(typeof input.pageSize === 'string' ? { pageSize: input.pageSize as any } : {}),
          ...(typeof input.landscape === 'boolean' ? { landscape: input.landscape } : {}),
          ...(footerText ? { footerText } : {}),
        });
        if (opts.onFileWritten) await opts.onFileWritten(finalPath);
        const base = `PDF written: ${finalPath}`;
        return { content: renamed ? `${base}${renderRenameSignal(inputAbs, finalPath)}` : base };
      } catch (err) {
        return { content: `Error generating PDF: ${(err as Error).message}`, isError: true };
      }
    },
  };
}

/** `create_artifact` — build an interactive multi-file app shown live
 *  inside the chat bubble (sandboxed `<iframe>` over the `chat-app://`
 *  protocol). Permission-gated like the other write-style tools; writes only
 *  into the current conversation's artifact pool (`chat_artifacts/<cid>/`),
 *  never the workspace. On success fires `onArtifactCreated` so the caller
 *  attaches it to the assistant message record. */
function createCreateArtifactTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'create_artifact',
    description:
      'Create an offline interactive HTML/CSS/JS artifact rendered live in chat. Use for calculators, dashboards, filters, simulations, quizzes, mini-games; prefer :::dashboard for static summaries. Input files: [{path, content, encoding?}], including top-level index.html; no network/CDN, use relative sibling files. Optional __cogseed/bridge.js provides send(payload)/resize. Do not paste HTML after calling.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short title shown above the embedded app. Optional; defaults to "Interactive app".' },
        files: {
          type: 'array',
          description: 'The app files. Must include a top-level "index.html". Max 20 files, 256KB/file, 1MB total.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Forward-slash relative path, e.g. "index.html" or "assets/app.js". No "..", no leading "/", no dotfiles, no "__cogseed/...".' },
              content: { type: 'string', description: 'File contents. UTF-8 text by default; for a binary extension set "encoding":"base64" and pass base64.' },
              encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Default "utf8". Use "base64" for image / font / wasm files.' },
            },
            required: ['path', 'content'],
          },
        },
      },
      required: ['files'],
    },
    async execute(input) {
      if (!getLocalExecGranted()) return deniedResult();
      const reception = resolveReceptionRoot(opts.receptionRoot);
      if (reception.kind === 'unavailable') return { content: reception.error, isError: true };
      if (reception.kind === 'root') {
        // Managed-container writes (chat_artifacts) live outside the single
        // confirmed root; a reception turn must not create them.
        return {
          content: errText('E_RECEPTION_TOOL_UNAVAILABLE', 'create_artifact is unavailable during a trusted reception turn. Write files inside the confirmed root with write_file instead.'),
          isError: true,
        };
      }
      const uid = opts.userId;
      const cid = opts.cid;
      if (!uid || !cid) {
        return { content: errText('E_NO_CONVERSATION', 'create_artifact is only available inside a conversation.'), isError: true };
      }
      // 空间化落盘：预热会话空间缓存，网页产物进入空间目录
      await warmConversationSpace(uid, cid);
      const r = chatArtifacts.createArtifact(uid, cid, opts.agentId || '', {
        title: (input as { title?: unknown }).title,
        files: (input as { files?: unknown }).files,
      });
      if (!r.ok) {
        // Cast in the error branch — `strictNullChecks: false` keeps the
        // whole `Result<>` union here (codebase-wide workaround).
        const errMsg = (r as { error?: string }).error || 'invalid artifact';
        log.warn('create_artifact reject', {
          user_id: maskId(uid),
          cid: maskId(cid),
          agent_id: maskId(opts.agentId),
          error: logErrorRef(new Error(errMsg)),
        });
        return { content: errText('E_BAD_ARTIFACT', errMsg), isError: true };
      }
      const resolved = chatArtifacts.resolveArtifactDir(uid, cid, r.artifactId);
      if (!resolved.ok) {
        return { content: errText('E_ARTIFACT_FINALIZE_FAILED', 'artifact directory could not be resolved after creation'), isError: true };
      }
      try {
        await finalizeProducedArtifact(resolved.dirPath, {
          userId: uid,
          cid,
          artifactId: r.artifactId,
          source: 'create_artifact',
        });
      } catch (err) {
        log.warn('create_artifact finalizer failed', {
          user_id: maskId(uid),
          cid: maskId(cid),
          artifact_id: maskId(r.artifactId),
          error: logErrorRef(err),
        });
        return { content: errText('E_ARTIFACT_FINALIZE_FAILED', (err as Error).message || 'artifact post-processing failed'), isError: true };
      }
      if (opts.onArtifactCreated) {
        try { opts.onArtifactCreated({ id: r.artifactId, title: r.title }); }
        catch (err) { log.warn('onArtifactCreated callback failed', { artifact_id: maskId(r.artifactId), error: logErrorRef(err) }); }
      }
      log.info('create_artifact created', {
        user_id: maskId(uid),
        cid: maskId(cid),
        agent_id: maskId(opts.agentId),
        artifact_id: maskId(r.artifactId),
        file_count: Array.isArray((input as { files?: unknown }).files) ? ((input as { files: unknown[] }).files.length) : undefined,
      });
      return {
        content:
          `Artifact "${r.title}" created (id ${r.artifactId}) — it is now shown to the user inside this reply, so do NOT paste its HTML in your message. ` +
          `To receive what the user does in it, the app calls ` +
          `parent.postMessage({ __cogseedArtifact: true, type: "submit", payload: <json-serialisable value> }, "*") ` +
          `(or, with <script src="__cogseed/bridge.js"></script>, window.cogseedArtifact.send(payload)); ` +
          `that becomes the user's next message to you.`,
      };
    },
  };
}

/** Wrapped `delete_file` tool — single-file unlink, sandboxed identically to
 *  `edit_file` (workspace + current attachment dir + writable extraRoots).
 *  Files inside that writable workspace scope are removed immediately.
 *  Destructive deletes outside that scope keep a per-call user click in the
 *  inline confirm card. The renderer may group multiple pending per-file
 *  tokens from the same turn into one card, but the tool still consumes one
 *  token per file.
 *
 *  Async token model (does NOT block the LLM turn — see
 *  delete-file-confirm.ts header):
 *    - First call: `delete_file({path})` (no token). Tool mints a token,
 *      emits/adds to a card, waits briefly for renderer visibility ack, and
 *      then returns with `requires_user_confirmation` so the LLM can keep
 *      doing other tool calls / finish the turn.
 *      Skill-creator authoring rules require the LLM to stop in prose
 *      after this and ask the user; never retry in the same turn.
 *    - Second call: `delete_file({path, confirmation_token})`. Tool
 *      checks the token's state:
 *        granted → unlink
 *        pending → tell LLM the user hasn't clicked yet
 *        denied  → tell LLM the user said no
 *        invalid → token expired / wrong path; mint a fresh one
 */
function createDeleteFileTool(opts: LocalToolsOpts): AgentTool {
  return {
    name: 'delete_file',
    description:
      'Delete one visible file. Files inside the current workspace/attachment/editor scope are deleted immediately. Files outside that scope use a two-step user confirmation flow: first call with path only to request a confirm card and get confirmation_token; after the user confirms, call again with path and token. Use this instead of bash rm.',
    inputSchema: {
      type: 'object',
      properties: {
        path: {
          type: 'string',
          description:
            'Relative or absolute path to the file to delete. Resolved against the conversation working directory.',
        },
        confirmation_token: {
          type: 'string',
          description:
            "Token returned by a prior delete_file call's `requires_user_confirmation` result. Pass it back on the second call to actually perform the unlink after the user has clicked the confirm card. Omit on the first call.",
        },
      },
      required: ['path'],
    },
    async execute(input, ctx) {
      if (!getLocalExecGranted()) return deniedResult();

      const rawPath = String(input.path ?? '');
      if (!rawPath) return { content: errText('E_BAD_INPUT', '`path` is required'), isError: true };
      const token = typeof input.confirmation_token === 'string' && input.confirmation_token.trim()
        ? input.confirmation_token.trim()
        : '';

      const abs = resolveAbs(ctx, rawPath);
      const scopeErr = guardDeletePath(opts, abs);
      if (scopeErr) {
        log.warn('delete_file scope reject', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: scopeErr, isError: true };
      }
      const requiresConfirmation = deleteRequiresUserConfirmation(opts, abs);

      // ── Step 2: token-bearing call → consume + unlink if granted.
      if (token && requiresConfirmation) {
        const outcome = consumeGrantedConfirmation(token, abs);
        if (outcome.outcome === 'pending') {
          return {
            content: errText(
              'E_AWAITING_USER',
              `${abs}: the user has not clicked the confirmation card yet. Stop the turn here, ask the user to confirm, and retry with the same confirmation_token after they reply.`,
            ),
            isError: true,
          };
        }
        if (outcome.outcome === 'denied') {
          log.info('delete_file denied by user', { user_id: maskId(opts.userId), path: logPathRef(abs) });
          return {
            content: errText(
              'E_USER_DENIED',
              `${abs}: the user declined the deletion. Do not retry; treat the file as kept.`,
            ),
            isError: true,
          };
        }
        if (outcome.outcome === 'invalid') {
          return {
            content: errText(
              'E_INVALID_TOKEN',
              `${abs}: the confirmation_token is unknown / expired / mismatched with the path. Call delete_file again WITHOUT the token to mint a fresh card.`,
            ),
            isError: true,
          };
        }
        // granted — verify file still exists and unlink.
        let st: fs.Stats;
        try { st = fs.statSync(abs); }
        catch (err) {
          log.warn('delete_file granted but missing', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return {
            content: errText('E_NOT_FOUND', `${abs}: file no longer exists (already removed?)`),
            isError: true,
          };
        }
        if (!st.isFile()) {
          return {
            content: errText('E_NOT_FILE', `${abs}: not a regular file`),
            isError: true,
          };
        }
        try { fs.unlinkSync(abs); }
        catch (err) {
          const msg = (err as Error).message;
          log.warn('delete_file unlink failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return {
            content: errText('E_DELETE_FAILED', `${abs}: unlink failed: ${msg}`),
            isError: true,
          };
        }
        log.info('delete_file removed', { user_id: maskId(opts.userId), path: logPathRef(abs) });
        return { content: `Deleted ${abs}` };
      }

      // ── Step 1: no token → check file exists, mint token + emit card.
      let st: fs.Stats;
      try { st = fs.statSync(abs); }
      catch (err) {
        log.warn('delete_file not found', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
        return {
          content: errText('E_NOT_FOUND', `${abs}: file does not exist`),
          isError: true,
        };
      }
      if (!st.isFile()) {
        return {
          content: errText('E_NOT_FILE', `${abs}: not a regular file (refuse to recursively delete directories from this tool)`),
          isError: true,
        };
      }
      if (!requiresConfirmation) {
        try { fs.unlinkSync(abs); }
        catch (err) {
          const msg = (err as Error).message;
          log.warn('delete_file unlink failed', { user_id: maskId(opts.userId), path: logPathRef(abs), error: logErrorRef(err) });
          return {
            content: errText('E_DELETE_FAILED', `${abs}: unlink failed: ${msg}`),
            isError: true,
          };
        }
        log.info('delete_file removed without confirmation', {
          user_id: maskId(opts.userId),
          path: logPathRef(abs),
          reason: isInWritableWorkspaceScope(opts, abs) ? 'workspace_scope' : 'all_files_auto',
        });
        return { content: `Deleted ${abs}` };
      }
      const newToken = requestDeleteConfirmation(abs, {
        display_path: rawPath,
        cid: opts.cid,
        turn_id: opts.turnId,
      });
      const cardVisible = await waitForDeleteConfirmationVisible(newToken);
      if (!cardVisible) {
        cancelDeleteConfirmation(newToken);
        log.warn('delete_file confirmation card unavailable', {
          user_id: maskId(opts.userId),
          cid: maskId(opts.cid),
          turn_id: maskId(opts.turnId),
          path: logPathRef(abs),
          confirmation_id: maskId(newToken),
        });
        return {
          content: errText(
            'E_CONFIRMATION_UNAVAILABLE',
            `${abs}: could not display the delete confirmation card, so no file was deleted. Tell the user the confirmation card did not appear and ask them to retry when the chat is visible.`,
          ),
          isError: true,
        };
      }
      log.info('delete_file confirmation requested', {
        user_id: maskId(opts.userId),
        cid: maskId(opts.cid),
        turn_id: maskId(opts.turnId),
        path: logPathRef(abs),
        confirmation_id: maskId(newToken),
      });
      return {
        content:
          `requires_user_confirmation: "${rawPath}" is outside the current writable workspace scope and needs the user's confirmation card.\n` +
          `confirmation_token: ${newToken}\n` +
          `Next step: stop calling tools this turn after requesting all intended deletes. In your reply prose, tell the user what you plan to delete and ask them to click the card. ` +
          `On the user's next reply, call delete_file again with BOTH \`path\` and \`confirmation_token\` set to complete the deletion.`,
      };
    },
  };
}

/** Build the array of local-machine tools for a single runner. */
export function createLocalTools(opts: LocalToolsOpts = {}): AgentTool[] {
  const reception = resolveReceptionRoot(opts.receptionRoot);
  const receptionActive = reception.kind !== 'absent';
  const tools: AgentTool[] = [
    createBashTool(opts),
    // Interactive CLI sessions, PDF renderers, promoted background runs and
    // chat artifacts either outlive the one-shot receiver approval or write to
    // managed containers outside the single confirmed root. They are not
    // offered on a trusted reception turn; bash + write_file/edit_file keep
    // their existing per-action approval semantics for the other rungs.
    ...(receptionActive ? [] : [
      createInteractiveCliStartTool(opts),
      createInteractiveCliReadTool(opts),
      createInteractiveCliSendTool(opts),
      createInteractiveCliCloseTool(opts),
    ]),
    createWriteFileTool(opts),
    createEditFileTool(opts),
    // delete_file has no receiver per-action approval hook (its confirmation
    // card is a local-user surface), so a trusted reception turn does not even
    // get the factory — not merely a name filter in the runner.
    ...(receptionActive ? [] : [createDeleteFileTool(opts)]),
    ...(receptionActive ? [] : [
      createMarkdownToPdfTool(opts),
      createHtmlToPdfTool(opts),
    ]),
    // Promoted (background) CLI runs: a run that outlived its turn is only
    // reachable through these, so they ship from the same factory.
    ...(receptionActive ? [] : createBackgroundRunTools({ ...(opts.userId ? { userId: opts.userId } : {}) })),
  ];
  if (opts.onOutputsPublished) tools.push(createPublishOutputsTool(opts));
  // `create_artifact` only makes sense on a conversation surface that
  // renders the embedded result and routes interactions back — i.e. a `cid`
  // plus an `onArtifactCreated` sink (group chat). Edit chats / ad-hoc runs
  // don't pass the sink, so the tool isn't offered there.
  if (!receptionActive && opts.cid && opts.onArtifactCreated) tools.push(createCreateArtifactTool(opts));
  return tools;
}

export { createFileTools } from './file-tools';

/** Exposed for tests / diagnostics. */
export { DENY_MESSAGE };

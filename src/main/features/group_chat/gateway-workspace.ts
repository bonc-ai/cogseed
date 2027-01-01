/** Managed gateway setup. No dispatch, approvals or session creation here. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { canonicalizePath, isSystemTmpDir } from '../../util/path-sandbox';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import * as agentsFeat from '../agents';
import { existingExplicitWorkspace } from './conv_workspace';
import { readState, setCodingProjectDir } from './state';

const log = createLogger('group_chat.gateway-workspace');

export async function resolveGatewayWorkingDir(
  uid: string, cid: string, cliAgent: agentsFeat.Agent,
  { personalWorkspace, workingDir, turnSpaceId, turnProjectId }: {
    personalWorkspace: boolean; workingDir: string; turnSpaceId?: string; turnProjectId?: string;
  },
): Promise<string> {
  // **CLI cwd**：非空间会话保持根工作区（历史行为）。CLI session
  // stores are cwd-hashed — `claude code` keeps sessions under
  // `~/.claude/projects/<encoded-cwd>/` — so a cwd that changes between
  // dispatches breaks `--resume <id>` with "No conversation found with
  // session ID …"。空间会话则与内置智能体分支一致，cwd 进空间工作区
  // （`spaces/<sid>/workspace/<slug>`）；slug 冻结在
  // `state.workspace_dir`（conv_workspace 惰性派生一次后不再变），因此
  // cwd 跨轮稳定，CLI resume 不受影响，同时保证空间隔离 + 空间产物扫描
  // （spaces_artifacts 只扫空间会话工作区）能收到 CLI 产出。
  const userWorkspace = await import("../user_workspace");
  let wsRoot: string;
  const botCodex = personalWorkspace && cliAgent.runtime?.kind === "p3394-gateway" && cliAgent.runtime.cli === "codex";
  if (botCodex || turnSpaceId) {
    // The owner and its Codex collaborator must see the same authorized
    // directory, including default spaces and explicit project selections.
    wsRoot = workingDir;
  } else {
    wsRoot = userWorkspace.getWorkspacePath(uid, turnProjectId);
  }
  // Coding agents (claude / codex / workbuddy) initialise the
  // per-conversation `coding_project_dir` from the agent detail page's
  // project-dir setting. Missing setting = effective workspace（空间会话
  // 则为空间工作区目录）。Once a conversation has a dir, later turns
  // keep using it; the agent can still ask the user to switch through
  // the standard directory form. Non-coding CLIs always use the
  // workspace. We defensively check the directory exists — if it
  // vanished, a required directory must be selected again before dispatch.
  let cliWorkingDir = wsRoot;
  if (botCodex) {
    const state = await readState(uid, cid);
    if (state.coding_project_dir_explicit) return workingDir;
    if (state.coding_project_dir !== workingDir) {
      await setCodingProjectDir(uid, cid, workingDir, { explicit: false });
    }
  } else if (
    agentsFeat.cliIsCodingAgent(
      cliAgent.runtime?.kind === "cli" || cliAgent.runtime?.kind === "p3394-gateway"
        ? cliAgent.runtime.cli
        : "",
    )
  ) {
    const dirInfo = agentsFeat.getCliProjectDirInfoForAgent(
      uid,
      cliAgent,
      turnProjectId,
    );
    // 空间会话：agent 详情页显式自定义目录（custom_path）仍优先；否则
    // cwd = 空间工作区目录。
    cliWorkingDir =
      turnSpaceId && !dirInfo.custom_path ? wsRoot : dirInfo.effective_path;
    await initializeCodingProjectDir(uid, cid, {
      ...dirInfo,
      effective_path: cliWorkingDir,
    });
    const stateFile = await readState(uid, cid);
    // Never recreate a removed user selection. The form below checks the
    // saved selection separately, even if the default workspace exists.
    if (stateFile.coding_project_dir_explicit) return existingExplicitWorkspace(stateFile) ?? wsRoot;
    if (dirInfo.mode === 'custom' && !dirInfo.exists) return wsRoot;
    let projDir = stateFile.coding_project_dir;
    // 存量修复：空间会话的 coding_project_dir 若落在空间工作区之外
    // （旧版固化的 userWorkSpace 根 / 换空间后的旧空间目录），且不是
    // 用户显式选择 → 惰性重指空间工作区目录（与 conv_workspace 的惰性
    // 迁移同思路，幂等）。空间工作区根 = wsRoot 的父目录
    // （spaces/<sid>/workspace），避免在 bus 里动态 import paths。
    if (
      turnSpaceId &&
      projDir
    ) {
      const spaceRoot = path.dirname(wsRoot);
      const resolvedProj = path.resolve(projDir);
      const inSpace =
        resolvedProj === spaceRoot ||
        resolvedProj.startsWith(spaceRoot + path.sep);
      if (!inSpace) {
        log.info('reset stale space working directory', { cid: maskId(cid) });
        await setCodingProjectDir(uid, cid, cliWorkingDir, {
          explicit: false,
        });
        projDir = cliWorkingDir;
      }
    }
    if (projDir) {
      try {
        if (fs.statSync(projDir).isDirectory()) cliWorkingDir = projDir;
      } catch {
        /* missing → fall through to wsRoot */
      }
    }
  }
  // CLI spawn 要求 cwd 已存在：child_process.spawn 遇到不存在的 cwd 会直接
  // ENOENT（报错文案只显示命令路径，极易误判为 CLI 未安装）。conv_workspace
  // 刻意不 mkdir（目录由产出工具惰性创建，聊天气泡轮零磁盘足迹）——但 CLI
  // 智能体从第一轮起就真实运行在该目录里，空间会话（cwd 进
  // spaces/<sid>/workspace/<slug>）若此前只有对话、从未产出过文件，目录就不
  // 存在，导致空间里外接 CLI agent 每轮必败（普通对话 cwd=userWorkSpace 根
  // 常驻存在，所以表现正常）。与 wrapped bash 工具的防御性 mkdir 同思路。
  try {
    fs.mkdirSync(cliWorkingDir, { recursive: true });
  } catch (err) {
    log.warn('gateway workspace mkdir failed', { cid: maskId(cid), error: logErrorRef(err) });
  }
  return cliWorkingDir;
}

/** Initialise the coding-agent project directory for a conversation.
 *
 *  The source is the agent detail page's local project-dir setting:
 *  custom override if present, otherwise the effective workspace for
 *  this conversation/project. This runs only while the conversation has
 *  no `coding_project_dir`; once set, that cwd stays stable for the
 *  conversation until the user explicitly switches it through the
 *  directory form. */
async function initializeCodingProjectDir(
  uid: string,
  cid: string,
  info: agentsFeat.AgentCliProjectDirInfo,
): Promise<void> {
  const cur = await readState(uid, cid);
  if (cur.coding_project_dir_explicit === true) return;
  if (cur.coding_project_dir && cur.coding_project_dir === info.effective_path) return;
  if (info.mode === "custom" && !info.exists) {
    log.info('custom workspace missing, awaiting choice', { cid: maskId(cid) });
    return;
  }
  const target = info.effective_path;
  if (!target) return;
  await setCodingProjectDir(uid, cid, target, {
    explicit: info.mode === "custom" && info.exists,
  });
  log.info('coding workspace initialized', { cid: maskId(cid) });
}

/** Build an `<agent-input-form>` block listing the agent's required
 *  inputs that are still unfulfilled, or return `null` when nothing is
 *  missing. Currently the only auto-injected input is `project_dir`
 *  (coding agents only); we read its fulfilment from `state.coding_project_dir`.
 *  Other required inputs the user has authored on the agent flow through
 *  here too — for those we have no per-conv storage yet, so they're
 *  re-asked on every dispatch (matches the "prompt every turn until
 *  collected" behaviour the in-process branch already has). */
export async function gatewayInputForm(
  uid: string,
  cid: string,
  agent: import("../agents").Agent,
): Promise<string | null> {
  const inputs = Array.isArray(agent.inputs) ? agent.inputs : [];
  if (!inputs.length) return null;
  const required = inputs.filter((f) => f.required);
  if (!required.length) return null;

  const state = await readState(uid, cid);
  const projectDir = state.coding_project_dir_explicit ? existingExplicitWorkspace(state) : state.coding_project_dir;

  const isFulfilled = (fieldId: string): boolean => {
    if (fieldId === "project_dir") return !!projectDir;
    return false;
  };

  const missing = required.filter((f) => !isFulfilled(f.id));
  if (!missing.length) return null;

  const body = JSON.stringify({
    agent_id: agent.agent_id,
    fields: missing,
  });
  return `<agent-input-form>\n${body}\n</agent-input-form>`;
}

/** Validate the host's required input, then bind only after the form write
 * succeeds. A retry may finish a missed write, never supersede a later choice. */
export async function prepareGatewayDirectoryChoice(
  uid: string, cid: string, agentId: string, value: unknown, isCurrent: () => boolean,
) {
  const agent = await agentsFeat.getAgentForChatDispatch(uid, agentId);
  if (!agent || agent.runtime?.kind !== 'p3394-gateway' || !agentsFeat.cliIsCodingAgent(agent.runtime.cli)
    || !agent.inputs?.some(field => field.id === 'project_dir' && field.type === 'directory' && field.required)) {
    return undefined;
  }
  const dir = typeof value === 'string' ? value.trim() : '';
  if (!path.isAbsolute(dir)) throw new Error('project_dir_not_found');
  const real = canonicalizePath(dir);
  if (isSystemTmpDir(real) || !fs.statSync(real, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error('project_dir_not_directory');
  }
  isCurrent();
  return async (replay: boolean) => {
    await setCodingProjectDir(uid, cid, real, { explicit: true, isCurrent, replay });
  };
}

/**
 * Connector visibility resolver + MCP-result stringifier.
 *
 * Until 2026-05 this file built one `AgentTool` per connector × tool and dumped the lot into the
 * AgentRunner's `tools[]`. That hit a hard wall once users started installing 5+ connectors —
 * the model's tool-selection accuracy drops sharply past 20–50 tools (Anthropic 30–50 / Cline
 * ~20 / Cursor ~40), and connect/disconnect events invalidated the entire prompt-cache prefix.
 *
 * Connectors are now surfaced through the three umbrella meta-tools in
 * `model/core-agent/connector-meta-tools.ts` (`list_connectors` / `list_connector_tools` /
 * `call_connector_tool`). The meta-tools share `resolveVisibleConnectors` here so the actor
 * visibility matrix (commander vs. agent worker, `enabled_connectors` whitelist,
 * `enabled_subtools` instance filter) is single-sourced.
 *
 * Actor scope:
 *   - `agentId === undefined` (commander) → every installed instance
 *   - `agentId` present → respect `agent.enabled_connectors`. `undefined` AND `[]` BOTH mean
 *     "no connectors" (intentionally stricter than `agent.skill_list`'s three-state — see
 *     PC/CLAUDE.md §6.5 "Per-agent scope"). Only a non-empty `string[]` grants access.
 *   - `instanceIds` provided (三态，来自 runner 解析的 `agent.enabled_connectors`) → takes
 *     precedence over `agentId` and restores the missing "inherit" state: `undefined` = 不收窄
 *     （继承 commander），`[]` = 零连接器，非空数组 = 收窄。任务会话用它在不改动存量 agent
 *     行为的前提下，把某个 agent 限定到指定的几个 MCP（如会议纪要 agent 只用腾讯会议 + MeshSeed）。
 *
 * Visibility resolution is intentionally side-effect free. It only reads local connector state;
 * Server/MCP restore, cache refresh, reconnect, and token checks happen during explicit connector
 * management flows or when `manager.callTool` actually needs to use the connector.
 */
import * as manager from './manager';
import * as agents from '../agents';
import { isConnectorEnabled } from '../component_enabled';
import { isConnectorRuntimeEnabled } from './availability';
import { isConnectorUsable, normalizeConnectorToolMetadata } from './types';
import type { ConnectorInstance, ToolSchema } from './types';

/** Convert MCP `callTool`'s raw result into a single string the LLM can read.
 *  MCP result shape: `{ content: [{type, text|data, …}], isError? }`. Only `text` parts are
 *  flattened. **Non-text parts are dropped**, with one placeholder line each, and the raw object
 *  is never re-serialised: `JSON.stringify(raw)` on a single image part put the whole base64 blob
 *  (200 KB in the original report) straight into the model's context, where it is both unreadable
 *  and billable. A model that is told "[1 image part omitted]" knows it did not get the picture;
 *  one handed a wall of base64 does not. */
const NON_TEXT_PART_PLACEHOLDER: Record<string, string> = {
  image: '[image part omitted — connector results are text-only]',
  audio: '[audio part omitted — connector results are text-only]',
  resource: '[embedded resource omitted — connector results are text-only]',
};

export function stringifyMcpResult(raw: unknown): string {
  if (raw == null) return '';
  if (typeof raw === 'string') return raw;
  if (typeof raw === 'object') {
    const obj = raw as { content?: unknown };
    if (Array.isArray(obj.content)) {
      const lines: string[] = [];
      for (const part of obj.content as Array<{ type?: string; text?: string }>) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') {
          lines.push(part.text);
          continue;
        }
        const placeholder = NON_TEXT_PART_PLACEHOLDER[String(part.type ?? '')];
        if (placeholder) lines.push(placeholder);
      }
      if (lines.length) return lines.join('\n');
      // A well-formed envelope with nothing usable in it: say so rather than falling through to
      // serialising the envelope itself.
      return '[connector returned no text content]';
    }
    // Not an MCP envelope at all — a plain object result. Keep it readable but bounded.
    try {
      const text = JSON.stringify(raw);
      return text.length > 8000 ? `${text.slice(0, 8000)}… [truncated]` : text;
    } catch { return String(raw); }
  }
  return String(raw);
}

/** Resolve the connectors visible to a given actor + the tool subset each one exposes.
 *  Returns one entry per visible instance; `tools` is post-`enabled_subtools` filter. Instances
 *  whose `tools_cache` is empty (e.g. cold-start before the first successful list_tools) are
 *  still returned with `tools: []`.
 *
 *  Google Workspace overlap: the all-in-one `google-workspace` connector intentionally coexists
 *  with the five single-service connectors. When both are visible to the current actor, the
 *  single-service connector wins for its service and the duplicate Workspace tools are hidden.
 *  This keeps the model from seeing two Gmail/Calendar/etc. routes for the same action while
 *  still letting Workspace provide any services the user did not connect separately. */
export async function resolveVisibleConnectors(
  uid: string,
  agentId: string | undefined,
  /**
   * 显式实例 id 白名单（来自 `agent.enabled_connectors`，由 runner 解析后传入）。
   * 与 `agentId` 的 `enabled_connectors` 语义不同：这里是三态，
   *   - `undefined` → 不做额外收窄（按 agentId 既有语义）；
   *   - `[]`        → 零连接器；
   *   - 非空数组     → 收窄到这些实例。
   * 存在的理由：`agentId` 存在但未声明 `enabled_connectors` 时，适配器语义是"零连接器"，
   * 而任务会话需要的是"继承 commander"；调用方用 `undefined` 表达继承、用数组表达收窄。
   */
  instanceIds?: string[],
): Promise<Array<{ instance: ConnectorInstance; tools: ToolSchema[] }>> {
  if (!uid) return [];
  const all = manager.listInstances(uid);
  if (!all.length) return [];
  // Usable-state filter: a persisted `connected` row with cached schemas may not yet have a live
  // process/socket after restart; `manager.callTool` establishes that one connection on demand.
  // A `connecting` / `disconnected` / `error` row still stays hidden because it needs discovery
  // or repair before it can be routed safely.
  //
  // `degraded` stays visible on purpose — it means "authorized, cached tools, last attempt failed
  // for a reason we expect to recover". Hiding it would remove the only thing that heals it (a tool
  // call), stranding the connector until a manual reconnect. This is the retry question, which is
  // deliberately separate from what the UI renders: `isConnectorVerifiedLive` gates the green card,
  // `isConnectorUsable` gates routing. Conflating them is what let a six-day-dead connector show
  // as connected while `callTool` failed every time.
  const connected = all.filter((i) => isConnectorUsable(i.status) && isConnectorRuntimeEnabled(uid, i.id));
  if (!connected.length) return [];
  // Per-user soft-disable filter (Connectors panel "停用" button). Separate from `agent.enabled_connectors`:
  // this filter applies to every actor including the commander; even a disconnected-by-user instance
  // that's still OAuth-grant-valid and MCP-connected stays hidden from the LLM until re-enabled.
  // See features/component_enabled.ts + CLAUDE.md §6.5 "Per-user enable toggle".
  const userEnabled = connected.filter((i) => isConnectorEnabled(uid, i.id));
  if (!userEnabled.length) return [];
  const scope = instanceIds !== undefined
    ? userEnabled.filter((i) => instanceIds.includes(i.id))
    : await _enabledInstancesForActor(uid, agentId, userEnabled);
  const resolved = scope.map((instance) => {
    const { enabled_subtools: allowed, tools_cache: cachedTools } = normalizeConnectorToolMetadata(instance);
    // Auth-session tools are never model-visible. They exist so the connector page can drive a
    // browser login through the adapter (see `local-cli-auth.ts`); exposing them would let the
    // model open a browser and start an authorization flow the user never asked for.
    const visible = cachedTools.filter((t) => !AUTH_SESSION_TOOL_NAMES.has(t.name));
    const tools = allowed === null
      ? visible
      : visible.filter((t) => allowed.includes(t.name));
    return { instance, tools };
  });
  return _dedupeGoogleWorkspaceTools(resolved);
}

/** Adapter tool names that manage a connector's own authorization session rather than returning
 *  provider data. Filtered here instead of by seeding `enabled_subtools`: the tool list is only
 *  known after the adapter's first `list_tools`, and a stored whitelist would silently hide any
 *  read tool added later. A deny-list of named tools needs no bookkeeping as the adapter grows. */
const AUTH_SESSION_TOOL_NAMES = new Set(['start_login', 'check_login', 'stop_login', 'prepare_meeting_change', 'commit_meeting_change', 'discard_meeting_change']);

async function _enabledInstancesForActor(
  uid: string,
  agentId: string | undefined,
  allInstances: ConnectorInstance[],
): Promise<ConnectorInstance[]> {
  if (!agentId) return allInstances;
  const agent = await agents.getAgentForChatDispatch(uid, agentId);
  const allowed = agent?.enabled_connectors;
  if (!Array.isArray(allowed) || allowed.length === 0) return [];
  const allowSet = new Set(allowed);
  return allInstances.filter((i) => allowSet.has(i.id));
}

const GOOGLE_WORKSPACE_ID = 'google-workspace';
type GoogleWorkspaceService = 'gmail' | 'gcal' | 'gdocs' | 'gsheets' | 'gtasks';

const GOOGLE_SERVICE_BY_CONNECTOR_ID: Record<string, GoogleWorkspaceService> = {
  gmail: 'gmail',
  gcal: 'gcal',
  gdocs: 'gdocs',
  gsheets: 'gsheets',
  gtasks: 'gtasks',
};

function _dedupeGoogleWorkspaceTools(
  visible: Array<{ instance: ConnectorInstance; tools: ToolSchema[] }>,
): Array<{ instance: ConnectorInstance; tools: ToolSchema[] }> {
  const workspace = visible.find((v) => v.instance.id === GOOGLE_WORKSPACE_ID);
  if (!workspace) return visible;

  // Collect tool names from every visible single-Google-service connector.
  // `bin/google-workspace-mcp-server.cjs` wraps the same five service
  // adapters the standalone connectors use, preserving each adapter's
  // original tool `name` and only adding a `[Gmail]` / `[Calendar]` / …
  // prefix to the `description`. So `name` is the strict equality
  // invariant — a service tool advertised under standalone `gmail`
  // shares its name byte-for-byte with the workspace's wrapped copy.
  // Matching by name is robust to a future UI polish that drops the
  // description prefix (which would silently break the prior
  // description-prefix dedup and re-expose both Gmail routes to the
  // model — the 20–50 tool-selection-accuracy cliff anti-pattern that
  // PC/CLAUDE.md §6.5 warns against).
  const shadowedNames = new Set<string>();
  for (const { instance, tools } of visible) {
    if (instance.id === GOOGLE_WORKSPACE_ID) continue;
    if (!GOOGLE_SERVICE_BY_CONNECTOR_ID[instance.id]) continue;
    for (const t of tools) shadowedNames.add(t.name);
  }
  if (!shadowedNames.size) return visible;

  return visible
    .map((v) => {
      if (v.instance.id !== GOOGLE_WORKSPACE_ID) return v;
      return {
        instance: v.instance,
        tools: v.tools.filter((t) => !shadowedNames.has(t.name)),
      };
    })
    // When all five single-service connectors are visible, the Workspace connector has no unique
    // tools left to expose to the model. Hide that empty duplicate route entirely.
    .filter((v) => v.instance.id !== GOOGLE_WORKSPACE_ID || v.tools.length > 0);
}

/** Test-only export — see `test/main/features/connectors/dedupe-google-workspace.test.ts`. */
export const _dedupeGoogleWorkspaceToolsForTest = _dedupeGoogleWorkspaceTools;

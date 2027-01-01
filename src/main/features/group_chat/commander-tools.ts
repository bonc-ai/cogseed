import type { AgentTool } from "#core-agent";
import { createLogger } from "../../logger";
import { genId12, nowIso, safeId } from "../../storage";
import { searchOpenTierSkills } from "../../model/core-agent/skill-registry";
import { readDisabledSets } from "../component_enabled";
import * as autoTasksFeat from "../auto_tasks";
import * as marketplaceFeat from "../marketplace";
import { readInstalls } from "../marketplace_installs";
import { COMMANDER_ID, USER_ID } from "./state";
import { readCollaborationSnapshot, updateActiveContextConflictStatusForActor,
  resolveActiveContextConflictForActor, type ContextConflictType } from "./collaboration";
import type { MarketplaceInstallRequest } from "./visibility";

const log = createLogger("group_chat.commander-tools");

interface MarketplaceTurn {
  marketplaceSearchResults?: Map<string, Partial<MarketplaceInstallRequest>>;
  pendingMarketplaceRequests?: MarketplaceInstallRequest[];
}

export function _toolJson(data: unknown): { content: string } {
  return { content: JSON.stringify(data) };
}

export function _toolError(error: string): { content: string; isError: true } {
  return { content: JSON.stringify({ ok: false, error }), isError: true };
}

function _clampLimit(
  raw: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function _trimText(raw: unknown, max = 2000): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  return s.length > max ? s.slice(0, max) : s;
}

function _normaliseMarketplaceKind(
  raw: unknown,
  allowBoth = false,
): "agent" | "skill" | "both" | null {
  const v = String(raw || (allowBoth ? "both" : ""))
    .trim()
    .toLowerCase();
  if (v === "agent" || v === "skill") return v;
  if (allowBoth && v === "both") return "both";
  return null;
}

function _compactMarketplaceItem(
  kind: "agent" | "skill",
  item: marketplaceFeat.MarketplaceAgent | marketplaceFeat.MarketplaceSkill,
  installedIds: Set<string>,
) {
  const installed = installedIds.has(item.id);
  const base = {
    kind,
    id: item.id,
    name: item.name,
    description_zh: item.description_zh || "",
    description_en: item.description_en || "",
    category: item.category || "",
    version: item.version,
    published_at: item.published_at,
    ...(typeof item.updated_at === "number"
      ? { updated_at: item.updated_at }
      : {}),
    create_uid: item.create_uid || "",
    download_count: item.download_count || 0,
    installed,
  };
  if (kind !== "agent") return base;
  const agent = item as marketplaceFeat.MarketplaceAgent;
  return {
    ...base,
    icon: agent.icon || "",
    color: agent.color || "",
  };
}

function _marketplaceSearchTerms(query: string): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    const v = s.trim();
    if (v.length < 2) return;
    if (out.includes(v)) return;
    out.push(v);
  };
  const commonHanTerms = [
    "学习",
    "论文",
    "学术",
    "阅读",
    "精读",
    "研究",
    "导师",
    "助教",
    "助手",
    "教育",
    "课程",
    "知识",
    "写作",
    "编程",
    "产品",
    "设计",
    "数据",
    "分析",
    "营销",
    "法律",
    "财务",
    "医学",
    "心理",
    "苏格拉底",
  ];
  const hanRuns: string[] = [];
  push(query);
  for (const token of query.split(/[\s,，;；:：|/]+/g)) {
    push(token);
    const runs = token.match(/[㐀-鿿]{2,}/g) || [];
    hanRuns.push(...runs);
    for (const run of runs) {
      for (const term of commonHanTerms) {
        if (run.includes(term)) push(term);
      }
    }
  }
  // Last-resort fallback for unknown Chinese compounds. Keep this after
  // full tokens + common terms so weird cross-boundary bigrams ("文学",
  // "习助") do not crowd out better English/user-supplied terms.
  for (const run of hanRuns) {
    for (let i = 0; i < run.length - 1; i += 1) push(run.slice(i, i + 2));
  }
  return out.slice(0, 12);
}

export function buildSkillSearchTool(uid: string): AgentTool {
  return {
    name: "skill_search",
    description: [
      "Find skills contributed by the user's global skill folders when the listed skills do not cover the task.",
      "These open-tier skills are NOT listed in the \"## Available skills\" block — use this when the listed skills and built-in tools do not cover the task.",
      "Returns each match's name, source, and SKILL.md path; read_file that path before invoking the skill.",
      "Matching is keyword-based over names + descriptions, which are often English — if a user-language query returns nothing, retry once with English keywords before concluding none exist.",
      "This does NOT search the marketplace catalog (use marketplace_search for installable resources) and installs nothing.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Capability text matched against skill names and descriptions. Leave empty to list available open-tier skills. Use the user language when possible.",
        },
        limit: {
          type: "number",
          description: "Maximum results to return (1-20). Default: 8.",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const query = _trimText(input?.query, 300);
      const limit = _clampLimit(input?.limit, 8, 1, 20);
      try {
        const { skills: disabledSkillIds } = readDisabledSets(uid);
        const res = await searchOpenTierSkills(
          uid,
          query,
          limit,
          disabledSkillIds,
        );
        return _toolJson({ ok: true, query, ...res });
      } catch (err) {
        return _toolError((err as Error).message || "skill search failed");
      }
    },
  };
}

export function buildAutoTasksListTool(uid: string, currentProjectId?: string): AgentTool {
  return {
    name: "auto_tasks_list",
    description: [
      "List existing automation tasks for the active user. Read-only.",
      "Use before updating, deleting, enabling, or disabling an automation so you can choose the correct task_id.",
      "Mutations are not done by this tool; emit an <auto-task> container in your final reply after reading the autotask-creator system skill.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        project_id: {
          type: "string",
          description:
            "Optional project id filter. Use \"__current__\" for the current conversation project when one exists.",
        },
        include_global: {
          type: "boolean",
          description:
            "When project_id is \"__current__\", also include global tasks with no project. Default false.",
        },
        limit: {
          type: "number",
          description: "Maximum tasks to return (1-200). Default 50.",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const limit = _clampLimit(input?.limit, 50, 1, 200);
      const rawProject = _trimText(input?.project_id, 128);
      const includeGlobal = input?.include_global === true;
      try {
        let tasks: autoTasksFeat.AutoTask[];
        if (rawProject === "__current__") {
          if (currentProjectId) {
            tasks = await autoTasksFeat.listTasks(uid, {
              projectId: currentProjectId,
            });
            if (includeGlobal) {
              const globalTasks = await autoTasksFeat.listTasks(uid, {
                projectId: null,
              });
              tasks = [...tasks, ...globalTasks];
            }
          } else {
            tasks = await autoTasksFeat.listTasks(
              uid,
              includeGlobal ? { projectId: null } : undefined,
            );
          }
        } else if (rawProject) {
          tasks = await autoTasksFeat.listTasks(uid, { projectId: rawProject });
        } else {
          tasks = await autoTasksFeat.listTasks(uid);
        }
        return _toolJson({
          ok: true,
          current_project_id: currentProjectId || "",
          tasks: tasks.slice(0, limit).map((t) => ({
            id: t.id,
            title: t.title || "",
            content: t.content,
            enabled: t.enabled,
            schedule: t.schedule,
            recipient: t.recipient || { kind: "commander" },
            ...(t.skill ? { skill: t.skill } : {}),
            ...(t.connector ? { connector: t.connector } : {}),
            ...(t.project_id ? { project_id: t.project_id } : {}),
            attachments: Array.isArray(t.attachments) ? t.attachments : [],
            device_name: t.device_name || "",
            last_run_at: t.last_run_at || "",
            created_at: t.created_at,
            updated_at: t.updated_at,
          })),
        });
      } catch (err) {
        return _toolError((err as Error).message || "auto_tasks_list failed");
      }
    },
  };
}

export function buildMarketplaceSearchTool(uid: string, w: MarketplaceTurn): AgentTool {
  return {
    name: "marketplace_search",
    description: [
      "Search the official marketplace catalog for agents and skills that are not already installed.",
      "Use this only when the currently installed agents/skills and built-in tools do not adequately cover the user task, and a marketplace resource could materially help.",
      "This tool only searches; it never installs. If you find one best candidate, call marketplace_request_install and then wait for the user decision.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description:
            "Search text describing the needed capability. Use the user language when possible.",
        },
        kind: {
          type: "string",
          enum: ["agent", "skill", "both"],
          description: "Resource kind to search. Default: both.",
        },
        category: {
          type: "string",
          description: "Optional marketplace category code.",
        },
        limit: {
          type: "number",
          description: "Maximum results per kind (1-20). Default: 5.",
        },
        include_installed: {
          type: "boolean",
          description: "Include resources already installed. Default: false.",
        },
        official_only: {
          type: "boolean",
          description:
            "When true, only return platform-authored rows (create_uid == \"0\"). Default: false.",
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
    async execute(input) {
      const query = _trimText(input?.query, 300);
      if (!query) return _toolError("`query` is required");
      const kind = _normaliseMarketplaceKind(input?.kind, true) || "both";
      const category = _trimText(input?.category, 80);
      const limit = _clampLimit(input?.limit, 5, 1, 20);
      const includeInstalled = input?.include_installed === true;
      const officialOnly = input?.official_only === true;
      const size = Math.max(
        10,
        Math.min(50, limit * (includeInstalled ? 1 : 3)),
      );
      try {
        const installs = await readInstalls(uid);
        const installedAgentIds = new Set(installs.agents.map((a) => a.id));
        const installedSkillIds = new Set(installs.skills.map((s) => s.id));
        const terms = _marketplaceSearchTerms(query);
        const filterRows = <T extends { id: string; create_uid?: string }>(
          rows: T[],
          installedIds: Set<string>,
        ): T[] =>
          rows
            .filter((row) => includeInstalled || !installedIds.has(row.id))
            .filter(
              (row) => !officialOnly || String(row.create_uid || "") === "0",
            )
            .slice(0, limit);
        const collectRows = async <T extends { id: string }>(
          fetchRows: (term: string) => Promise<{ list: T[]; total: number }>,
        ): Promise<{ rows: T[]; total: number }> => {
          const merged = new Map<string, T>();
          let maxTotal = 0;
          for (const term of terms) {
            const res = await fetchRows(term);
            maxTotal = Math.max(maxTotal, res.total || 0);
            for (const row of res.list || []) {
              if (!merged.has(row.id)) merged.set(row.id, row);
            }
            if (merged.size >= limit * 3) break;
          }
          return { rows: Array.from(merged.values()), total: maxTotal };
        };

        const result: {
          ok: true;
          query: string;
          searched_terms: string[];
          agents?: ReturnType<typeof _compactMarketplaceItem>[];
          skills?: ReturnType<typeof _compactMarketplaceItem>[];
          totals: { agents?: number; skills?: number };
        } = { ok: true, query, searched_terms: terms, totals: {} };

        if (kind === "agent" || kind === "both") {
          const res = await collectRows((term) =>
            marketplaceFeat.listMarketplaceAgents({
              q: term,
              ...(category ? { category } : {}),
              size,
            }),
          );
          const rows = filterRows(res.rows || [], installedAgentIds);
          result.agents = rows.map((a) =>
            _compactMarketplaceItem("agent", a, installedAgentIds),
          );
          if (result.agents.length) {
            if (!w.marketplaceSearchResults)
              w.marketplaceSearchResults = new Map();
            for (const agent of result.agents) {
              const meta = agent as {
                id: string;
                icon?: string;
                color?: string;
                description_zh?: string;
                description_en?: string;
                category?: string;
                create_uid?: string;
              };
              w.marketplaceSearchResults.set(`agent:${agent.id}`, {
                icon: meta.icon || "",
                color: meta.color || "",
                description_zh: meta.description_zh || "",
                description_en: meta.description_en || "",
                category: meta.category || "",
                create_uid: meta.create_uid || "",
              });
            }
          }
          result.totals.agents = res.total || 0;
        }
        if (kind === "skill" || kind === "both") {
          const res = await collectRows((term) =>
            marketplaceFeat.listMarketplaceSkills({
              q: term,
              ...(category ? { category } : {}),
              size,
            }),
          );
          const rows = filterRows(res.rows || [], installedSkillIds);
          result.skills = rows.map((s) =>
            _compactMarketplaceItem("skill", s, installedSkillIds),
          );
          if (result.skills.length) {
            if (!w.marketplaceSearchResults)
              w.marketplaceSearchResults = new Map();
            for (const skill of result.skills) {
              w.marketplaceSearchResults.set(`skill:${skill.id}`, {
                description_zh: skill.description_zh || "",
                description_en: skill.description_en || "",
                category: skill.category || "",
                create_uid: skill.create_uid || "",
              });
            }
          }
          result.totals.skills = res.total || 0;
        }
        return _toolJson(result);
      } catch (err) {
        return _toolError(
          (err as Error).message || "marketplace search failed",
        );
      }
    },
  };
}

export function buildMarketplaceInstallTool(uid: string, cid: string, w: MarketplaceTurn): AgentTool {
  return {
    name: "marketplace_request_install",
    description: [
      "Ask the user to approve installing exactly one marketplace agent or skill found via marketplace_search.",
      "This tool does not install anything. It renders a confirmation card for the user; after calling it, stop and wait for the user decision.",
      "Use it only when the candidate is clearly useful for the current task. Prefer one best candidate over several speculative requests.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["agent", "skill"] },
        id: {
          type: "string",
          description: "Marketplace resource id from marketplace_search.",
        },
        name: {
          type: "string",
          description: "Human-readable resource name from marketplace_search.",
        },
        icon: {
          type: "string",
          description: "For agents only: icon token from marketplace_search.",
        },
        color: {
          type: "string",
          description: "For agents only: color token from marketplace_search.",
        },
        description_zh: {
          type: "string",
          description: "Chinese description from marketplace_search.",
        },
        description_en: {
          type: "string",
          description: "English description from marketplace_search.",
        },
        category: {
          type: "string",
          description: "Category code from marketplace_search.",
        },
        create_uid: {
          type: "string",
          description:
            "Author uid from marketplace_search; \"0\" means official.",
        },
        version: {
          type: "string",
          description: "Version from marketplace_search.",
        },
        published_at: {
          type: "number",
          description: "Published timestamp from marketplace_search.",
        },
        updated_at: {
          type: "number",
          description:
            "Updated timestamp from marketplace_search; include when present.",
        },
        reason: {
          type: "string",
          description:
            "Short user-facing reason this resource helps the current task.",
        },
      },
      required: ["kind", "id", "name", "version", "published_at", "reason"],
      additionalProperties: false,
    },
    async execute(input) {
      const kind = _normaliseMarketplaceKind(input?.kind, false);
      if (kind !== "agent" && kind !== "skill")
        return _toolError("`kind` must be agent or skill");
      const id = _trimText(input?.id, 128);
      if (!safeId(id)) return _toolError("invalid marketplace id");
      const version = _trimText(input?.version, 80);
      if (!version) return _toolError("`version` is required");
      const publishedAt = Number(input?.published_at);
      if (!Number.isFinite(publishedAt))
        return _toolError("`published_at` must be a number");
      const name = _trimText(input?.name, 160) || id;
      const reason = _trimText(input?.reason, 800);
      if (!reason) return _toolError("`reason` is required");
      const searchMeta = w.marketplaceSearchResults?.get(`${kind}:${id}`);
      const rawUpdatedAt = input?.updated_at ?? searchMeta?.updated_at;
      const updatedAt = rawUpdatedAt == null ? NaN : Number(rawUpdatedAt);
      const icon =
        kind === "agent"
          ? _trimText(input?.icon, 64) || _trimText(searchMeta?.icon, 64)
          : "";
      const color =
        kind === "agent"
          ? _trimText(input?.color, 64) || _trimText(searchMeta?.color, 64)
          : "";
      const descriptionZh =
        _trimText(input?.description_zh, 1200) ||
        _trimText(searchMeta?.description_zh, 1200);
      const descriptionEn =
        _trimText(input?.description_en, 1200) ||
        _trimText(searchMeta?.description_en, 1200);
      const reqCategory =
        _trimText(input?.category, 80) || _trimText(searchMeta?.category, 80);
      const createUid =
        _trimText(input?.create_uid, 80) ||
        _trimText(searchMeta?.create_uid, 80);

      try {
        const installs = await readInstalls(uid);
        const alreadyInstalled =
          kind === "agent"
            ? installs.agents.some((a) => a.id === id)
            : installs.skills.some((s) => s.id === id);
        if (alreadyInstalled) {
          return _toolJson({
            ok: true,
            already_installed: true,
            kind,
            id,
            instruction:
              "This resource is already installed; use the installed agent or skill directly.",
          });
        }
      } catch (err) {
        log.warn(
          `marketplace_request_install readInstalls failed cid=${cid}: ${(err as Error).message}`,
        );
      }

      if (!w.pendingMarketplaceRequests) w.pendingMarketplaceRequests = [];
      const existing = w.pendingMarketplaceRequests.find(
        (r) => r.kind === kind && r.id === id,
      );
      if (existing) {
        return _toolJson({
          ok: true,
          request_id: existing.request_id,
          status: "pending_user_confirmation",
          note: "A confirmation request for this resource is already staged in this turn. Stop and wait for the user decision.",
        });
      }
      const req: MarketplaceInstallRequest = {
        request_id: genId12(),
        kind,
        id,
        name,
        ...(kind === "agent" && icon ? { icon } : {}),
        ...(kind === "agent" && color ? { color } : {}),
        ...(descriptionZh ? { description_zh: descriptionZh } : {}),
        ...(descriptionEn ? { description_en: descriptionEn } : {}),
        ...(reqCategory ? { category: reqCategory } : {}),
        ...(createUid ? { create_uid: createUid } : {}),
        version,
        published_at: publishedAt,
        ...(Number.isFinite(updatedAt) ? { updated_at: updatedAt } : {}),
        reason,
        status: "pending",
        requested_at: nowIso(),
      };
      w.pendingMarketplaceRequests.push(req);
      return _toolJson({
        ok: true,
        request_id: req.request_id,
        status: "pending_user_confirmation",
        instruction:
          "Stop and wait for the user to install or skip this marketplace resource.",
      });
    },
  };
}

export function buildSetConflictStatusTool(uid: string, cid: string): AgentTool {
  return {
    name: "set_context_conflict_status",
    description: [
      "Update the review status of an active shared-context conflict.",
      "Use gathering_evidence, under_review, or awaiting_user while collecting evidence or waiting for explicit user input.",
      "This never resolves a conflict or accepts a proposal.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        conflict_id: { type: "string" },
        status: {
          type: "string",
          enum: ["detected", "gathering_evidence", "under_review", "awaiting_user"],
        },
        conflict_type: {
          type: "string",
          enum: ["fact", "recommendation", "implementation", "quality", "preference", "safety"],
        },
        reason: { type: "string" },
      },
      required: ["conflict_id", "status"],
      additionalProperties: false,
    },
    async execute(input) {
      const conflictId = _trimText(input?.conflict_id, 160);
      if (!conflictId) return _toolError("conflict_id is required");
      try {
        const updated = await updateActiveContextConflictStatusForActor(
          uid,
          cid,
          conflictId,
          {
            status: input?.status as "detected" | "gathering_evidence" | "under_review" | "awaiting_user",
            ...(typeof input?.conflict_type === "string"
              ? { conflict_type: input.conflict_type as ContextConflictType }
              : {}),
            ...(typeof input?.reason === "string" ? { reason: input.reason } : {}),
          },
          COMMANDER_ID,
        );
        const conflict = updated.collaboration?.active_conflicts.find((item) => item.id === conflictId);
        return _toolJson({ ok: true, conflict: conflict || null, collaboration: updated.collaboration });
      } catch (err) {
        return _toolError((err as Error).message || "failed to update context conflict status");
      }
    },
  };
}

export function buildResolveConflictTool(uid: string, cid: string, currentSourceActorId?: string): AgentTool {
  return {
    name: "resolve_context_conflict",
    description: [
      "Resolve an active shared-context conflict only after sufficient evidence or explicit user input is available.",
      "Do not invent proposal ids; selected ids must belong to the conflict.",
      "User-preference and high-risk conflicts require explicit user input before resolution.",
      "Use accept for exactly one proposal, merge for at least two proposals, or reject with no selected proposals.",
    ].join(" "),
    inputSchema: {
      type: "object",
      properties: {
        conflict_id: { type: "string" },
        decision: { type: "string", enum: ["accept", "reject", "merge"] },
        selected_proposal_ids: { type: "array", items: { type: "string" } },
        text: { type: "string" },
        reason: { type: "string" },
      },
      required: ["conflict_id", "decision", "selected_proposal_ids", "text"],
      additionalProperties: false,
    },
    async execute(input) {
      const conflictId = _trimText(input?.conflict_id, 160);
      if (!conflictId) return _toolError("conflict_id is required");
      try {
        const snapshot = await readCollaborationSnapshot(uid, cid);
        const conflict = snapshot?.active_conflicts.find((item) => item.id === conflictId);
        if (!conflict) return _toolError("context conflict not found");
        const resolvedBy =
          conflict.status === "awaiting_user" && currentSourceActorId === USER_ID
            ? USER_ID
            : COMMANDER_ID;
        const resolved = await resolveActiveContextConflictForActor(
          uid,
          cid,
          conflictId,
          {
            decision: input?.decision as "accept" | "reject" | "merge",
            selected_proposal_ids: Array.isArray(input?.selected_proposal_ids) ? input.selected_proposal_ids as string[] : [],
            text: typeof input?.text === "string" ? input.text : "",
            ...(typeof input?.reason === "string" ? { reason: input.reason } : {}),
          },
          resolvedBy,
        );
        const resolvedConflict = resolved.context.conflicts.find((item) => item.id === conflictId);
        return _toolJson({
          ok: true,
          resolved_by: resolvedBy,
          conflict: resolvedConflict || null,
          collaboration: resolved.collaboration,
        });
      } catch (err) {
        return _toolError((err as Error).message || "failed to resolve context conflict");
      }
    },
  };
}

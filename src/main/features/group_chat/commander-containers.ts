import { t } from "../../i18n";
import { createLogger } from "../../logger";
import * as agentsFeat from "../agents";
import * as skillsFeat from "../skills";
import * as autoTasksFeat from "../auto_tasks";
import { extractAgentFieldBlocks, extractSkillContainers } from "./router";
import type { TurnFinishedEvent } from "./plan_executor";
import type { GroupMessageFailureKind } from "./visibility";

const log = createLogger("group_chat.commander-containers");

/** Minimal HTML escape for embedding raw error strings inside the
 *  failure-style `<span>` we emit on stream errors. Keeps `<`/`>`/`&`/`"`
 *  out of the renderer's markdown-ish rendering pass without pulling in
 *  a full sanitizer. */
export function escapeHtmlForBubble(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Render a quality-validator rejection as a friendly user warning followed
 *  by a structured JSON fenced block. The fenced block survives into the
 *  LLM's own message history, giving it precise feedback to act on if the
 *  user asks for a fix in the next turn — no separate retry channel needed. */
function _formatValidationFailure(
  failed: {
    path: string;
    report: {
      violations: Array<{
        rule: string;
        level: string;
        field: string;
        snippet: string;
        suggested_fix: string;
      }>;
    };
  }[],
): string {
  const friendly =
    "<span style=\"color:var(--danger)\">⚠️ Some skill files failed quality validation and were not written.</span>";
  const machine = JSON.stringify(
    {
      validation_failed: failed.flatMap((f) =>
        f.report.violations
          .filter((v) => v.level === "EXTREME")
          .map((v) => ({
            path: f.path,
            rule: v.rule,
            field: v.field,
            snippet: v.snippet,
            suggested_fix: v.suggested_fix,
          })),
      ),
    },
    null,
    2,
  );
  return `${friendly}\n\n\`\`\`json\n${machine}\n\`\`\``;
}

function _formatValidationWarnings(
  warnings: {
    path: string;
    report: {
      violations: Array<{
        rule: string;
        level: string;
        field: string;
        snippet: string;
        suggested_fix: string;
      }>;
    };
  }[],
): string {
  const friendly =
    "<span style=\"color:var(--muted)\">ℹ️ Quality validator advisories (the files were written):</span>";
  const items = warnings.flatMap((w) =>
    w.report.violations
      .filter((v) => v.level !== "EXTREME")
      .map((v) => `  - ${w.path}: **${v.rule}** — ${v.suggested_fix}`),
  );
  return `${friendly}\n${items.join("\n")}`;
}


interface ContainerContext {
  cid: string;
  turnSpaceId?: string;
  turnProjectId?: string;
  markTurnFailure: (kind: GroupMessageFailureKind, code: string) => void;
}

/** Called only for a non-aborted Commander reply. Keep the original mutation order. */
export async function applyCommanderContainers(uid: string, text: string, context: ContainerContext) {
  const agents = await applyAgents(uid, text, context);
  const skills = await applySkills(uid, agents.workingText, context);
  const workingText = await applyAutomations(uid, skills.workingText, context);
  return { workingText, createdAgents: agents.createdAgents, createdSkills: skills.createdSkills };
}

async function applyAgents(uid: string, workingText: string, context: ContainerContext) {
  const { cid, turnSpaceId, turnProjectId, markTurnFailure } = context;
  const createdAgents: NonNullable<TurnFinishedEvent['createdAgents']> = [];
  const r = extractAgentFieldBlocks(workingText);
  if (r.blocks.length) {
    workingText = r.cleanText;
    // Apply each `<agent>` block independently. A failed block appends
    // its own warning span to workingText and is omitted from
    // createdAgents — the chip slot only fills when the spec was
    // actually written. Subsequent blocks still attempt their own apply.
    for (const fields of r.blocks) {
      if (!Object.keys(fields).length) continue;
      const editId = fields.agent_id;
      try {
        if (editId) {
          const target = await agentsFeat.getAgentForUser(uid, editId);
          if (!target) {
            markTurnFailure("validation", "agent_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_edit_not_found", { id: editId })}</span>`;
          } else if (target.source !== "custom") {
            workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_edit_marketplace_blocked")}</span>`;
          } else if (agentsFeat.isCliAgent(target)) {
            markTurnFailure("validation", "agent_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_edit_external_blocked")}</span>`;
          } else {
            // The open-source build only permits main-chat edits for
            // user-owned custom agents. Marketplace/external agents are
            // edited through their detail surfaces or forked first.
            const updated = await agentsFeat.updateAgentSpecForUser(uid, editId, fields);
            if (updated) {
              createdAgents.push({
                agent_id: updated.agent_id,
                name: updated.name,
                kind: "updated",
              });
              const droppedSkills = await agentsFeat.unresolvedSkillRefsForAgent(uid, updated.agent_id, fields.skill_list);
              if (droppedSkills.length) {
                workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_skills_dropped", { names: droppedSkills.join("、") })}</span>`;
              }
            } else {
              markTurnFailure("validation", "agent_mutation_rejected");
              workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_update_failed")}</span>`;
            }
          }
        } else {
          // 带上出生上下文，新 Agent 才能承接前序项目的认知资产与会话来源；
          // 没有这一步生成出来的只有角色提示，被问到前序项目的术语只能瞎猜。
          const ag = await agentsFeat.createAgentFromBlocks(uid, fields, {
            userId: uid,
            ...(cid ? { conversationId: cid } : {}),
            ...(turnProjectId ? { projectId: turnProjectId } : {}),
          });
          if (ag) {
            createdAgents.push({
              agent_id: ag.agent_id,
              name: ag.name,
              kind: "created",
            });
            const droppedSkills = await agentsFeat.unresolvedSkillRefsForAgent(uid, ag.agent_id, fields.skill_list);
            if (droppedSkills.length) {
              workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_skills_dropped", { names: droppedSkills.join("、") })}</span>`;
            }
            // Space-scoped conv: auto-add the new agent to the space's
            // extra_agents so it's actually reachable from this conversation
            // (commander picker filters by the space scope; LLM dispatch is
            // gated by the same space scope).
            // Without this hop the user creates an agent and immediately
            // can't @-mention it from the same conv — observed bug shape
            // when the space predates the new agent.
            if (turnSpaceId) {
              try {
                const spacesFeatBind = await import("../spaces");
                await spacesFeatBind.addSpaceResource(
                  uid,
                  turnSpaceId,
                  "agent",
                  ag.agent_id,
                );
                log.info(
                  `auto-added agent ${ag.agent_id} to space ${turnSpaceId} after commander creation`,
                );
              } catch (err) {
                log.warn(
                  `auto-add agent failed cid=${cid} sid=${turnSpaceId} aid=${ag.agent_id}: ${(err as Error).message}`,
                );
              }
            }
          } else {
            markTurnFailure("validation", "agent_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">${t("chat.agent_create_failed_missing_fields")}</span>`;
          }
        }
      } catch (err) {
        const verb = editId ? "edit" : "create";
        log.error(
          `${verb}-agent failed cid=${cid}: ${(err as Error).message}`,
        );
        markTurnFailure("validation", "agent_mutation_rejected");
        workingText = `${workingText}\n\n<span style="color:var(--danger)">${t(editId ? "chat.agent_edit_error" : "chat.agent_create_error", { message: (err as Error).message })}</span>`;
      }
    }
  }
  return { workingText, createdAgents };
}

async function applySkills(uid: string, workingText: string, context: ContainerContext) {
  const { cid, turnSpaceId, markTurnFailure } = context;
  const createdSkills: NonNullable<TurnFinishedEvent['createdSkills']> = [];
  // `<skill>` container — parallel to `<agent>` above. Commander only.
  // The container is independent of `<agent>`; both can co-exist in one
  // turn in principle, though the prompt encourages one-at-a-time. Best-
  // effort: a rejected file path within the container does not abort the
  // remaining writes, mirroring the per-skill edit chat. The localized
  // error string returned by `applySkillContainerFromCommander` already
  // covers built-in / not-found / charset / collision cases — bus only
  // appends the pill.
  const skillR = extractSkillContainers(workingText);
  if (skillR.containers.length) {
    workingText = skillR.cleanText;
    // Apply each `<skill>` container independently. A failed container
    // appends its own warning span and is omitted from createdSkills —
    // the chip slot only fills when the spec was actually written.
    for (const container of skillR.containers) {
      try {
        const result =
          await skillsFeat.applySkillContainerFromCommander(uid, container);
        if (result.ok && result.skillId && result.name && result.kind) {
          createdSkills.push({
            skill_id: result.skillId,
            name: result.name,
            kind: result.kind,
          });
          if (result.rejected && result.rejected.length) {
            const list = result.rejected.map((p) => `\`${p}\``).join(", ");
            markTurnFailure("validation", "skill_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">⚠️ Some skill files were rejected: ${list}</span>`;
          }
          // Quality validator rejections: surface friendly warning to the
          // user PLUS a structured fenced block so the LLM sees the
          // violations in its own message history on the next turn and
          // can rewrite. The fenced block is opaque to bus — it's just
          // text that survives into history.
          if (result.validation_failed && result.validation_failed.length) {
            markTurnFailure("validation", "skill_mutation_rejected");
            workingText = `${workingText}\n\n${_formatValidationFailure(result.validation_failed)}`;
          }
          if (
            result.validation_warnings &&
            result.validation_warnings.length
          ) {
            workingText = `${workingText}\n\n${_formatValidationWarnings(result.validation_warnings)}`;
          }
          // Space-scoped conv: auto-add the new skill so the LLM in this
          // conv actually sees it via getSystemPromptBlock allowlist. Same
          // bug shape as the agent auto-add above — without this the user
          // creates a skill, the file lands on disk, but the LLM in this
          // space conv can never invoke it (allowlist excludes it).
          if (turnSpaceId && result.kind === "created") {
            try {
              const spacesFeatBind = await import("../spaces");
              await spacesFeatBind.addSpaceResource(
                uid,
                turnSpaceId,
                "skill",
                result.skillId,
              );
              log.info(
                `auto-added skill ${result.skillId} to space ${turnSpaceId} after commander creation`,
              );
            } catch (err) {
              log.warn(
                `auto-add skill failed cid=${cid} sid=${turnSpaceId} sid=${result.skillId}: ${(err as Error).message}`,
              );
            }
          }
        } else {
          // Quality-blocked create: result has validation_failed even on
          // ok:false. Display the structured violations so the LLM sees
          // them in history and the user gets the same modal-style info.
          // Plain error (missing-name / collision / etc) shows the
          // localized message only.
          if (result.validation_failed && result.validation_failed.length) {
            markTurnFailure("validation", "skill_mutation_rejected");
            workingText = `${workingText}\n\n${_formatValidationFailure(result.validation_failed)}`;
          } else {
            markTurnFailure("validation", "skill_mutation_rejected");
            workingText = `${workingText}\n\n<span style="color:var(--danger)">⚠️ ${result.error || "Skill operation failed."}</span>`;
          }
        }
      } catch (err) {
        const verb = container.skillId ? "edit" : "create";
        log.error(
          `${verb}-skill failed cid=${cid}: ${(err as Error).message}`,
        );
        markTurnFailure("validation", "skill_mutation_rejected");
        workingText = `${workingText}\n\n<span style="color:var(--danger)">⚠️ Skill ${verb} failed: ${(err as Error).message}</span>`;
      }
    }
  }
  return { workingText, createdSkills };
}

async function applyAutomations(uid: string, workingText: string, context: ContainerContext) {
  const { cid, markTurnFailure } = context;
  // `<auto-task>` container — commander-only automation CRUD. The skill
  // teaches the model the field protocol; bus executes it through
  // features/auto_tasks so renderer and model mutations share validation.
  const autoR = autoTasksFeat.extractAutoTaskContainers(workingText);
  if (autoR.containers.length) {
    workingText = autoR.cleanText;
    for (const container of autoR.containers) {
      try {
        const result =
          await autoTasksFeat.applyAutoTaskContainerFromCommander(
            uid,
            container,
            {
              sourceAttachmentCid: cid,
            },
          );
        if (result.ok) {
          const name = escapeHtmlForBubble(
            result.title || result.taskId || "auto task",
          );
          const verb = result.kind || "updated";
          const label =
            verb === "created"
              ? "created"
              : verb === "updated"
                ? "updated"
                : verb === "deleted"
                  ? "deleted"
                  : verb === "enabled"
                    ? "enabled"
                    : "disabled";
          workingText = `${workingText}\n\n<span>Automation ${label}: ${name}</span>`;
        } else {
          markTurnFailure("operation", "auto_task_operation_failed");
          workingText = `${workingText}\n\n<span style="color:var(--danger)">⚠️ Automation operation failed: ${escapeHtmlForBubble(result.error || "unknown error")}</span>`;
        }
      } catch (err) {
        log.error(
          `auto-task container failed cid=${cid}: ${(err as Error).message}`,
        );
        markTurnFailure("operation", "auto_task_operation_failed");
        workingText = `${workingText}\n\n<span style="color:var(--danger)">⚠️ Automation operation failed: ${escapeHtmlForBubble((err as Error).message)}</span>`;
      }
    }
  }
  return workingText;
}

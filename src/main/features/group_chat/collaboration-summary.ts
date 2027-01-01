import type { SharedTaskContext, ContextProposal } from '../collaboration_control/types';
import { isActiveConflict } from './workflow-dependencies';

function bulletList(items: Array<{ text: string }>, limit = 8): string[] {
  return items.slice(-limit).map((item) => `- ${item.text}`);
}

function compactSummary(value: unknown, limit = 240): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function displayActorId(value: string): string {
  const text = compactSummary(value, 80);
  return text
    .replace(/[._-]+/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase()) || "Agent";
}

export function buildSharedContextSummaryFromContext(
  context: SharedTaskContext,
): string {
  const parts: string[] = [
    `Context Revision: ${context.revision}`,
    "## Shared Task Context",
    `Objective: ${context.objective}`,
    `Phase: ${context.phase}`,
  ];
  if (context.constraints.length)
    parts.push("", "### Constraints", ...bulletList(context.constraints));
  if (context.facts.length)
    parts.push("", "### Facts", ...bulletList(context.facts));
  if (context.decisions.length)
    parts.push("", "### Decisions", ...bulletList(context.decisions));
  if (context.open_questions.length)
    parts.push("", "### Open Questions", ...bulletList(context.open_questions));
  if (context.risks.length)
    parts.push("", "### Risks", ...bulletList(context.risks));
  if (context.artifacts.length) {
    parts.push(
      "",
      "### Artifacts",
      ...context.artifacts
        .slice(-5)
        .map(
          (item) => `- ${compactSummary(item.id, 100)}${item.summary ? `: ${compactSummary(item.summary)}` : ""}`,
        ),
    );
  }

  const outputs = Object.values(context.agent_outputs || {}).slice(-5);
  if (outputs.length) {
    parts.push(
      "",
      "### Agent Outputs",
      ...outputs.map(
        (output) => `- ${displayActorId(output.actor_id)}: ${compactSummary(output.summary)}`,
      ),
    );
  }

  const activeConflicts = (context.conflicts || []).filter(isActiveConflict).slice(-5);
  if (activeConflicts.length) {
    const proposalById = new Map((context.proposals || []).map((proposal) => [proposal.id, proposal]));
    parts.push(
      "",
      "### Active Conflicts",
      ...activeConflicts.map((conflict) => {
        const proposals = conflict.proposal_ids
          .map((id) => proposalById.get(id))
          .filter((proposal): proposal is ContextProposal => !!proposal)
          .slice(-5)
          .map((proposal) => compactSummary(proposal.text, 180));
        const proposalText = proposals.length ? proposals.join(" | ") : "pending proposals";
        return `- ${compactSummary(conflict.conflict_key, 120)} (${conflict.status}): ${proposalText}`;
      }),
      "Pending proposals are not accepted decisions.",
    );
  }
  return parts.join("\n");
}

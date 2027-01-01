import { taskLearningMetadata } from '../cogseed_backend/types';
import { COMMANDER_ID, USER_ID } from './state';
import type { CidState } from './bus-runtime-types';
import type { GroupMessage, ChatUseSelection, WakeRequestSummary } from './visibility';
import { buildMention } from './router';
import type { EnqueueParams } from './bus';

export function assertEnqueueCurrent(params: EnqueueParams): void {
  if (params.isCurrent && !params.isCurrent()) throw new Error('inbound lifecycle changed');
}

export function releasePendingEnqueue(state: CidState): void {
  state.pendingEnqueues -= 1;
  if (state.pendingEnqueues === 0 && state.pendingEnqueueWaiters.size > 0) {
    const waiters = [...state.pendingEnqueueWaiters];
    state.pendingEnqueueWaiters.clear();
    for (const resolve of waiters) resolve();
  }
}

export function composeEnqueuedMessage(
  params: EnqueueParams, sourceScope: GroupMessage['source_scope'],
  { msgId, ts, to, unknown, pendingWakeRequests, mentions, recipientEpochs, rewrittenText, useSelections }: {
    msgId: string; ts: string; to: string[]; unknown: string[]; pendingWakeRequests: WakeRequestSummary[];
    mentions: string[]; recipientEpochs: Record<string, number>; rewrittenText: string; useSelections: ChatUseSelection[];
  },
): GroupMessage {
  const { fromActorId } = params;
  const msg: GroupMessage = {
    ...taskLearningMetadata(params),
    id: msgId,
    ts,
    from: fromActorId,
    to,
    ...(unknown.length ? { unknown_mentions: unknown } : {}),
    ...(pendingWakeRequests.length
      ? { wake_requests: pendingWakeRequests }
      : {}),
    ...(mentions.length ? { mentions } : {}),
    ...(Object.keys(recipientEpochs).length
      ? { p3394: { recipient_epochs: recipientEpochs } }
      : {}),
    text: rewrittenText,
    // The Commander's in-context KStar review (<kstar-review>…</kstar-review>)
    // is a host-internal self-evolution signal, not user-facing content. Tag
    // it so the renderer never shows it as a chat bubble while the record
    // stays in the message stream for closure parsing.
    ...(rewrittenText.includes('<kstar-review>')
      ? { system_kind: 'kstar_review' as const }
      : {}),
    ...(params.failure_kind ? { failure_kind: params.failure_kind } : {}),
    ...(params.failure_code ? { failure_code: params.failure_code } : {}),
    ...(params.terminal_status ? { terminal_status: params.terminal_status } : {}),
    ...(sourceScope ? { source_scope: sourceScope } : {}),
    ...(params.actionRequestId ? { action_request_id: params.actionRequestId } : {}),
    ...(params.model_text && params.model_text.trim()
      ? { model_text: params.model_text }
      : {}),
    ...(params.attachments && params.attachments.length
      ? { attachments: params.attachments }
      : {}),
    ...(useSelections.length ? { use_selections: useSelections } : {}),
    ...(params.references && params.references.length
      ? { references: params.references }
      : {}),
    ...(params.space_asset_refs && params.space_asset_refs.length
      ? { space_asset_refs: params.space_asset_refs }
      : {}),
    ...(params.recall_projection_card ? { recall_projection_card: params.recall_projection_card } : {}),
    ...(params.projection_receipt ? { projection_receipt: params.projection_receipt } : {}),
    ...(params.recall_citations && params.recall_citations.length
      ? { recall_citations: params.recall_citations }
      : {}),
    ...(params.recall_fallback ? { recall_fallback: params.recall_fallback } : {}),
    ...(params.kstar_review_card ? { kstar_review_card: params.kstar_review_card } : {}),
    ...(params.kstar_envelope_confirm ? { kstar_envelope_confirm: params.kstar_envelope_confirm } : {}),
    ...(params.asset_change_approval_card ? { asset_change_approval_card: params.asset_change_approval_card } : {}),
    ...(params.produced && params.produced.length
      ? { produced: params.produced }
      : {}),
    ...(params.form ? { form: params.form } : {}),
    ...(params.creation_draft ? { creation_draft: params.creation_draft } : {}),
    ...(params.group_ack ? { group_ack: true } : {}),
    ...(params.created_agents && params.created_agents.length
      ? { created_agents: params.created_agents }
      : {}),
    ...(params.created_skills && params.created_skills.length
      ? { created_skills: params.created_skills }
      : {}),
    ...(params.artifacts && params.artifacts.length
      ? { artifacts: params.artifacts }
      : {}),
    ...(params.cognition_save_receipts && params.cognition_save_receipts.length
      ? { cognition_save_receipts: params.cognition_save_receipts }
      : {}),
    ...(params.marketplace_requests && params.marketplace_requests.length
      ? { marketplace_requests: params.marketplace_requests }
      : {}),
    ...(params.kstar_dispatch_narration
      ? { kstar_dispatch_narration: params.kstar_dispatch_narration }
      : {}),
    ...(params.plan_announcement ? { plan_announcement: true } : {}),
    ...(params.dispatch ? { dispatch: true } : {}),
    ...(params.seg !== undefined ? { seg: params.seg } : {}),
    ...(params.process && params.process.length
      ? { process: params.process }
      : {}),
    ...(params.exec_meta ? { exec_meta: params.exec_meta } : {}),
    ...(params.delegation_result ? { delegation_result: params.delegation_result } : {}),
    ...(params.delegation_card ? { delegation_card: params.delegation_card } : {}),
    ...(params.forwarded_from ? { forwarded_from: params.forwarded_from } : {}),
    ...(params.handback_note ? { handback_note: params.handback_note } : {}),
    ...(params.main_bot_handoff_cid ? { main_bot_handoff_cid: params.main_bot_handoff_cid } : {}),
    ...(params.member_snapshot ? { member_snapshot: params.member_snapshot } : {}),
    ...(params.runId ? { run_id: params.runId } : {}),
    ...(params.run_summary ? { run_summary: params.run_summary } : {}),
    ...(params.turn_id ? { turn_id: params.turn_id } : {}),
    ...(params.metrics ? { metrics: params.metrics } : {}),
    ...(params.turn_end ? { turn_end: true as const } : {}),
  };

  return msg;
}

export function _normalizeUseSelections(value: unknown): ChatUseSelection[] {
  const raw = Array.isArray(value) ? value : [];
  const out: ChatUseSelection[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind =
      rec.kind === "skill"
        ? "skill"
        : rec.kind === "connector"
          ? "connector"
          : "";
    if (!kind) continue;
    const id = String(rec.id || rec.name || "").trim();
    const name = String(rec.name || rec.id || "").trim();
    if (!id && !name) continue;
    const cleanId = id || name;
    const key = `${kind}:${cleanId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      kind,
      id: cleanId,
      ...(name && name !== cleanId ? { name } : {}),
    });
  }
  return out;
}

export function rewriteRecipientMentions(text: string, to: string[], idToName: ReadonlyMap<string, string>) {
  // Rewrite raw `@<agent_id>` in the message body to `@<display_name>` so
  // users never see hex strings in the persisted chat. The LLM commander
  // sometimes still reaches for ids despite the prompt — it sees prior
  // turns in its own session jsonl and mimics that pattern; cleaning the
  // output stream is more reliable than keeping the prompt perfectly tuned.
  // Only rewrites whole-token matches (regex word boundary) so embedded
  // ids inside other content don't get touched. `buildMention` preserves
  // whitespace in multi-word display names (see its header).
  let rewrittenText = text;
  for (const [aid, name] of idToName) {
    if (!name || name === aid) continue;
    const safeAid = aid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const re = new RegExp(`@${safeAid}\\b`, "g");
    rewrittenText = rewrittenText.replace(re, buildMention(name));
  }

  // Strip ALL `@user` / `@commander` mentions when they're the routed
  // recipient — not just leading. The addressee lives in `to`; any literal
  // `@<recipient>` in the body is redundant noise. Mid-prose mentions
  // (e.g. "ok @user, about...") are common LLM filler that users find annoying.
  // Why ONLY user/commander and not agents: `@<agent>` from commander is
  // informational (shows observers which agent got dispatched), so we keep
  // those. Agents addressing user/commander gain nothing from the literal.
  // The Chinese aliases (`@指挥官` / `@用户`) get the same treatment so
  // Chinese-form mentions don't slip through.
  const stripTokens = new Set<string>();
  for (const r of to) {
    if (r === USER_ID) {
      stripTokens.add("user");
      stripTokens.add("用户");
    } else if (r === COMMANDER_ID) {
      stripTokens.add("commander");
      stripTokens.add("指挥官");
    }
  }
  if (stripTokens.size) {
    // Strip the `@<token>` itself (preserving any preceding separator), then
    // run a tidy pass to fix the whitespace/punctuation orphans the strip
    // creates. This 2-step keeps prose punctuation around the mention
    // intact: "received @user, about" → "received, about" (comma stays),
    // but "ok @user end" → "ok end" (space-bounded mid-word).
    for (const tok of stripTokens) {
      const safeTok = tok.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const re = new RegExp(
        `(^|\\s|[,，:：。！？!?])@${safeTok}(?=$|\\s|[,，:：。！？!?])`,
        "g",
      );
      rewrittenText = rewrittenText.replace(re, (_full, prev) => prev);
    }
    // Clean up: orphan whitespace before punctuation, doubled spaces, edges.
    rewrittenText = rewrittenText.replace(/[ \t]+([,，:：。！？!?])/g, "$1");
    rewrittenText = rewrittenText.replace(/[ \t]{2,}/g, " ");
    rewrittenText = rewrittenText.replace(/\n[ \t]+/g, "\n");
    rewrittenText = rewrittenText.trim();
  }

  return rewrittenText;
}

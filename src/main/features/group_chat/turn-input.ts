/** Native input construction, scoped to the actor's view and the active request. */
import * as fs from 'node:fs';
import type { HistoryResource } from '#core-agent';
import { createLogger } from '../../logger';
import { logErrorRef, maskId } from '../../util/log-redact';
import type { KStarDecisionRecord } from '../kstar/dispatch-decision';
import type { QueueItem } from './bus';
import type { Actor } from './state';
import { readSlice, buildReplayPrefix, type ChatMessageReference } from './visibility';
import type { ProcessEvent } from './turn-process';

const log = createLogger('group_chat.turn-input');

export function escapeXmlAttr(s: string): string {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function buildKstarExpectationPreface(kstarDecision: KStarDecisionRecord | undefined): string {
  if (!kstarDecision?.required) return "";
  const exp = kstarDecision.expectation;
  if (!exp) return "";
  return [
    "<agent-task-introduction>",
    "在使用工具或开始执行前，先用自然语言说明你理解的任务、预期结果和执行计划。不要等待用户确认，也不要使用固定 K/S/T/AAR 模板；说明后直接继续执行。",
    exp.situation ? `当前情境：${exp.situation}` : "",
    exp.task ? `任务：${exp.task}` : "",
    exp.result_hat ? `预期结果：${exp.result_hat}` : "",
    exp.action_hat ? `执行计划：${exp.action_hat}` : "",
    "</agent-task-introduction>",
    "",
  ].filter(Boolean).join("\n");
}

interface Input {
  cid: string;
  actor: Actor;
  item: Readonly<QueueItem>;
  sessionId: string;
  turnProjectId?: string;
  reception: boolean;
  isExternal: () => Promise<boolean>;
  onSkipped: (event: ProcessEvent) => void;
}

async function history(uid: string, input: Input) {
  const { item, cid, actor, sessionId, turnProjectId } = input;
  let messageText = item.llmPayload;
  if (input.reception || item.frozenPersonalInput) return { messageText, replayReferences: [] as ChatMessageReference[] };
  let replayReferences: ChatMessageReference[] = [];
  try {
    const sessionFile = (
      await import("../../model/core-agent/session-store")
    ).sessionFileFor(sessionId);
    const sessionExists =
      fs.existsSync(sessionFile) && fs.statSync(sessionFile).size > 0;
    // A trusted inbound A2A reception must never replay the local transcript:
    // the visibility slice and its references are host-private. The reception
    // turn rebuilds only the allowed peer Q/A projection in its model session.
    if (!sessionExists) {
      const slice = await readSlice(uid, cid, actor.id);
      const replay = buildReplayPrefix(slice, item.msgId);
      const triggerIndex = slice.findIndex(
        (message) => message.id === item.msgId,
      );
      const replayHistory =
        triggerIndex >= 0 ? slice.slice(0, triggerIndex) : slice;
      replayReferences = replayHistory
        .flatMap((message) => message.references || [])
        .slice(0, 40);
      if (replay.prefix) messageText = `${replay.prefix}${item.llmPayload}`;
    }
  } catch (err) {
    log.warn('replay prefix unavailable', { cid: maskId(cid), error: logErrorRef(err) });
  }
  // A handoff digest comes from the main transcript and remains host-only.
  if (actor.kind === 'agent' && item.fromActorId !== actor.id && !item.internalControl && !item.tap
    && !await input.isExternal()) {
    try {
      const { buildSwitchedAgentContextDigest } = await import('./context_handoff');
      const digest = await buildSwitchedAgentContextDigest(uid, cid, actor.id, item.msgId, { projectIdHint: turnProjectId });
      if (digest) messageText = `${digest}\n\n${messageText}`;
    } catch (error) {
      log.warn('handoff digest unavailable', { cid: maskId(cid), error: logErrorRef(error) });
    }
  }
  return { messageText, replayReferences };
}

export async function prepareTurnInput(uid: string, input: Input) {
  const { cid, item } = input;
  const previous = await history(uid, input);
  let messageText = previous.messageText;
  // Attach a `<attachments>` manifest block listing files uploaded on this
  // user turn (text / pdf / Office docs / image with absolute paths + kinds).
  // Library files are intentionally not path-injected; use kb_search/kb_read.
  // Image bytes ride alongside via ChatOptions.images so the vision model sees
  // them on the same user turn — the manifest entry carries `attached="inline"`
  // so the LLM doesn't waste a read_file round-trip re-fetching what it already has.
  let turnImages: Array<{
    data: string;
    mediaType: "image/png" | "image/jpeg" | "image/gif" | "image/webp";
  }> = [];
  let turnAttachmentMetadata = {
    hasAttachments: !!(item.attachments && item.attachments.length),
    attachmentTypes: [] as string[],
  };
  const turnHistoryResources: HistoryResource[] = [];
  if (item.attachments && item.attachments.length) {
    try {
      const attachmentsMod = await import("../chat_attachments");
      for (const name of item.attachments) {
        const resolved = attachmentsMod.resolveAttachmentAbsPath(
          uid,
          cid,
          name,
        );
        if (resolved.ok) {
          turnHistoryResources.push({
            kind: "attachment",
            path: resolved.absPath,
            name,
            note: `Uploaded ${resolved.kind} attachment.`,
          });
        }
      }
      const { manifest, images, skipped, metadata } =
        await attachmentsMod.buildAttachmentManifest(
          uid,
          cid,
          item.attachments,
        );
      turnAttachmentMetadata = metadata;
      if (manifest) messageText = `${manifest}\n${messageText}`;
      if (images.length) turnImages = images;
      if (skipped.length) {
        const skippedEvent = {
          stream: "attachment",
          data: { phase: "skipped", items: skipped },
        };
        input.onSkipped(skippedEvent);
        const skippedXml = skipped
          .map((s) => {
            const name = escapeXmlAttr(String(s.name || ""));
            const reason = escapeXmlAttr(String(s.reason || ""));
            return `<file name="${name}" status="skipped" reason="${reason}"/>`;
          })
          .join("\n");
        messageText = `<attachments-skipped>\n${skippedXml}\n</attachments-skipped>\n${messageText}`;
      }
    } catch (err) {
      log.warn('attachment manifest unavailable', { cid: maskId(cid), error: logErrorRef(err) });
    }
  }
  // Local attachment names and paths are private even in a shared CID.
  if (!input.reception && !item.frozenPersonalInput) {
    try {
      const { buildConversationAttachmentIndex } =
        await import("../chat_attachments");
      const index = await buildConversationAttachmentIndex(uid, cid, {
        excludeNames: item.attachments || [],
      });
      if (index) messageText = `${index}\n${messageText}`;
    } catch (err) {
      log.warn('attachment index unavailable', { cid: maskId(cid), error: logErrorRef(err) });
    }
  }
  return {
    messageText: buildKstarExpectationPreface(item.kstarDecision) + messageText,
    replayReferences: previous.replayReferences, turnImages, turnAttachmentMetadata, turnHistoryResources,
  };
}

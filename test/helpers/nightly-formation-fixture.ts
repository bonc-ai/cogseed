/** Test fixtures for the real conversation-turn formation boundary. Callers own a
 * temporary workspace. Synthetic user evidence is explicitly labeled and is
 * additional to the input references; it never pretends that an empty/legacy
 * ref was evidence. No production gate is mocked or switched off. */
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SaveRecallCandidateInput, RecallCandidateRecord } from '../../src/main/features/recall/candidate-service';
import type { CaptureContextSummary } from '../../src/main/features/recall/capture-context-summary';

function assertTempWorkspace(workspaceRoot: string): void {
  const resolved = fs.realpathSync(workspaceRoot);
  const tmpRoot = fs.realpathSync(os.tmpdir());
  if (!resolved.startsWith(tmpRoot)) {
    throw new Error(`nightly formation fixture refuses a non-temporary workspace: ${workspaceRoot}`);
  }
}

/** Materialize a completed ordinary personal-bot conversation turn, its capture
 * and its provenance proof. Deterministic for a given (user, input), so a second
 * call with the same input reuses the same turn/capture. */
export async function prepareNightlyCandidateInput(userId: string, input: SaveRecallCandidateInput,
  options: { quote?: string; terminalText?: string; legacyNightly?: boolean } = {}): Promise<SaveRecallCandidateInput> {
  if (input.manual === true) throw new Error('manual input is not a formation fixture');
  assertTempWorkspace(String(process.env.COGSEED_WORKSPACE_ROOT || ''));
  const { activateUser } = await import('../../src/main/features/users');
  activateUser(userId);
  const { updateRecallCaptureSettings } = await import('../../src/main/features/recall/capture-settings');
  await updateRecallCaptureSettings(userId, { enabled: true });
  const { normalizeCognitionSourceRefsForWrite } = await import('../../src/main/features/recall/source-service');
  const { captureContextSourceDigest, validateCaptureContextSummary } = await import('../../src/main/features/recall/capture-context-summary');
  const { captureSummaryDecisionDigest } = await import('../../src/main/features/recall/capture-provenance');
  const { cognitionMessageSourceId } = await import('../../src/main/features/recall/source-catalog');
  const { readRecallJsonRecord, writeRecallJsonRecord } = await import('../../src/main/features/recall/store');
  if (input.captureProvenance) {
    const existing = await readRecallJsonRecord(userId, 'captures', input.captureProvenance.captureId);
    if (!existing || existing.ownerId !== userId || existing.executionPolicy !== 'turn'
      || !['extracting', 'review_ready'].includes(String(existing.status))) {
      throw new Error('explicit fixture proof requires an existing turn extraction');
    }
    await writeRecallJsonRecord(userId, 'captures', existing.id, { ...existing, status: 'extracting' });
    return input; // The real save validates this proof; do not rewrite it.
  }
  const identity = createHash('sha256').update(JSON.stringify({ userId, captureKey: input.captureKey,
    judgment: input.judgment, value: input.value, type: input.suggestedType, scope: input.suggestedScope,
    action: input.suggestedAction, target: input.targetAssetId, refs: input.sourceRefs, evidence: input.evidenceRefs,
    quote: options.quote ?? null, terminalText: options.terminalText ?? null, legacyNightly: options.legacyNightly === true })).digest('hex').slice(0, 20);
  const captureId = `capture-turn-${createHash('sha256').update(JSON.stringify(['fixture-turn', userId, identity])).digest('hex').slice(0, 32)}`;
  const conversationId = `fixture-conv-${identity}`;
  const runId = `fixture-run-${identity}`;
  const turnId = `fixture-turn-${identity}`;
  const requestId = `fixture-req-${identity}`;
  const assistantId = `assistant-fixture-${createHash('sha256').update(userId).digest('hex').slice(0, 8)}`;
  const messageId = `fixture-user-${identity}`;
  const terminalId = `fixture-terminal-${identity}`;
  const existingCapture = await readRecallJsonRecord(userId, 'captures', captureId);
  const now = typeof existingCapture?.extractionCompletedAt === 'string' ? existingCapture.extractionCompletedAt : new Date().toISOString();
  const messageAt = new Date(Date.parse(now) - 86_400_000).toISOString();
  const quote = options.quote ?? 'Synthetic test user evidence: retain reusable source checks and confirm each proposed durable insight.';
  const terminalText = options.terminalText ?? 'Synthetic assistant completion for the reusable source check.';

  if (options.legacyNightly) {
    const nightlyMessages = [{ id: messageId, role: 'user' as const, text: quote, discovery: true }];
    const maxInput = 4000;
    const slice = Math.floor((maxInput - 1_000) / 8);
    const segmentIds: string[] = [];
    for (let start = 0; start < quote.length; start += slice) {
      segmentIds.push(`m0:${start}`);
      if (Math.min(start + slice, quote.length) < start + slice) break;
    }
    const sourceChars = quote.length;
    const summary = validateCaptureContextSummary({
      sourceDigest: captureContextSourceDigest(nightlyMessages), completedAt: now,
      topics: [{ title: 'Synthetic fixture requirement', content: quote, conditions: [], unresolved: [], attribution: 'user_requirement',
        evidence: [{ messageId, quote, role: 'user', start: 0, end: quote.length }] }],
      coverage: { messageCount: 1, sourceChars, segmentCount: segmentIds.length, processedSegmentIds: segmentIds, maxInputChars: maxInput },
    }, nightlyMessages);
    const sourceId = cognitionMessageSourceId(conversationId, messageId);
    const proof = { pipeline: 'nightly_conversation' as const, captureId: `fixture-nightly-${identity}`, messageIds: [messageId],
      valueJudgment: { eligible: true as const, reason: 'Synthetic fixture evidence for a reusable requirement.',
        evidence: [{ messageId, sourceId, quote, role: 'user' as const }], judgedAt: now,
        summaryDigest: captureSummaryDecisionDigest(summary) }, extractionCompletedAt: now };
    await writeRecallJsonRecord(userId, 'captures', proof.captureId, { schemaVersion: 2, ownerId: userId, id: proof.captureId,
      taxonomyVersion: 2, conversationId, terminalRunId: runId, anchorMessageId: messageId, messageIds: [messageId],
      status: 'extracting', visibility: 'visible', screeningStatus: 'qualified', executionPolicy: 'nightly',
      reviewDay: now.slice(0, 10), attempt: 1, candidateIds: [], createdAt: now, updatedAt: now,
      contextSummary: summary, valueJudgment: proof.valueJudgment, extractionCompletedAt: now });
    const { cognitionMessageSourceRef } = await import('../../src/main/features/recall/source-locator');
    return { ...input, captureKey: input.captureKey || `fixture-nightly-${identity}`, captureProvenance: proof,
      sourceRefs: normalizeCognitionSourceRefsForWrite([
        { kind: 'conversation', subtype: 'session', taxonomyVersion: 2, id: conversationId },
        cognitionMessageSourceRef(conversationId, { id: messageId, text: quote }),
      ]) };
  }

  // A real local agent definition so the personal-bot membership read resolves.
  const { userAgentsDir } = await import('../../src/main/paths');
  const agentDir = path.join(userAgentsDir(userId), assistantId);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent.json'), JSON.stringify({
    agent_id: assistantId, name: 'Synthetic fixture assistant', description_en: 'Synthetic fixture assistant',
    description_zh: 'Synthetic fixture assistant', workflow: 'Deliver a verified report.', skill_list: [],
  }));

  const { conversationLayout } = await import('../../src/main/util/project-layout');
  const { appendJsonlAtomic, readJsonl, readJson, writeJson } = await import('../../src/main/storage');
  const { fileEditLock } = await import('../../src/main/util/locks');
  const layout = conversationLayout(userId, conversationId, null);
  const conversation = { ownerId: userId, conversation_id: conversationId, title: 'Synthetic turn fixture conversation',
    kind: 'normal', agent_id: '', skill_id: '', session_id: `group-${conversationId}`,
    personal_bot_agent_id: assistantId, created_at: messageAt, updated_at: messageAt };
  await writeJson(layout.metaFile, conversation);
  await fileEditLock(layout.indexFile).runExclusive(async () => {
    const raw = await readJson<any>(layout.indexFile);
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw.items) ? raw.items : [];
    if (!rows.some(row => row.conversation_id === conversationId)) {
      const next = [...rows, conversation];
      await writeJson(layout.indexFile, Array.isArray(raw) || !Array.isArray(raw.items) ? next : { ...raw, items: next });
    }
  });
  const existingMessages = await readJsonl<{ id: string }>(layout.messageFile);
  if (!existingMessages.some(message => message.id === messageId)) {
    await appendJsonlAtomic(layout.messageFile, { id: messageId, ts: messageAt, from: 'user', to: ['commander'],
      text: quote, run_id: runId, action_request_id: requestId });
  }
  if (!existingMessages.some(message => message.id === terminalId)) {
    await appendJsonlAtomic(layout.messageFile, { id: terminalId, ts: messageAt, from: assistantId, to: ['user'],
      text: terminalText, run_id: runId, turn_id: turnId, turn_end: true,
      source_scope: { version: 1, assistant_id: assistantId, workspace_id: null } });
  }

  // Accepted submit claim + original personal-bot root run, completed and settled.
  const group = await import('../../src/main/features/group_chat');
  const runs = await import('../../src/main/features/group_chat/run_store');
  await group._writeSubmitClaim(userId, conversationId, requestId, { version: 1, request_id: requestId,
    payload_hash: 'a'.repeat(64), state: 'accepted', updated_at: messageAt, run_id: runId,
    message_id: messageId, recipient_ids: [assistantId], dispatch_turn_ids: { [assistantId]: turnId } });
  let run = await runs.readRun(userId, conversationId, runId);
  if (!run) {
    run = await runs.createRun({ uid: userId, cid: conversationId, runId, submittedText: quote,
      memberAgentIds: [assistantId], mentionAgentIds: [assistantId],
      personalBotRoot: true, personalBotOwnerId: assistantId });
    if (!run) throw new Error('fixture run unavailable');
  }
  if (run.status !== 'completed') {
    await runs.recordRunDispatch(userId, conversationId, runId, assistantId, turnId);
    await runs.recordRunActorTerminal(userId, conversationId, runId, assistantId, { terminal: 'done', messages: 1 });
    await runs.recordPersonalBotFinalDelivery(userId, conversationId, runId, assistantId, terminalId, {
      version: 1, resolution: 'none', run_id: runId, conversation_id: conversationId,
      source_message_id: messageId, actor_id: assistantId, turn_id: turnId,
      owner_final_delivery_step_id: terminalId, raw_state_read: 'succeeded', control_binding_attempted: false,
    });
    await runs.updateRun(userId, conversationId, runId, row => ({ ...row, status: 'completed' }));
  }

  const messages = [
    { id: messageId, role: 'user' as const, text: quote, discovery: true },
    { id: terminalId, role: 'assistant' as const, text: terminalText, discovery: true },
  ];
  const sourceChars = messages.reduce((sum, message) => sum + message.text.length, 0);
  const maxInputChars = 4000;
  const sliceSize = Math.floor((maxInputChars - 1_000) / 8);
  const segmentIds: string[] = [];
  messages.forEach((message, index) => {
    if (!message.text.length) { segmentIds.push(`m${index}:0`); return; }
    for (let start = 0; start < message.text.length; start += sliceSize) {
      let end = Math.min(start + sliceSize, message.text.length);
      if (end < message.text.length && /[\uD800-\uDBFF]/.test(message.text[end - 1]!)) end--;
      segmentIds.push(`m${index}:${start}`);
      if (end < start + sliceSize) break;
    }
  });
  const summary: CaptureContextSummary = validateCaptureContextSummary({
    sourceDigest: captureContextSourceDigest(messages), completedAt: now,
    topics: [{ title: 'Synthetic fixture requirement', content: quote, conditions: [], unresolved: [], attribution: 'user_requirement',
      evidence: [
        { messageId, quote, role: 'user', start: 0, end: quote.length },
        { messageId: terminalId, quote: terminalText, role: 'assistant', start: 0, end: terminalText.length },
      ] }],
    coverage: { messageCount: messages.length, sourceChars, segmentCount: segmentIds.length,
      processedSegmentIds: segmentIds, maxInputChars },
  }, messages);
  const sourceId = cognitionMessageSourceId(conversationId, messageId);
  const { cognitionMessageSourceRef } = await import('../../src/main/features/recall/source-locator');
  const syntheticRefs = [
    { kind: 'conversation' as const, subtype: 'session' as const, taxonomyVersion: 2 as const, id: conversationId },
    cognitionMessageSourceRef(conversationId, { id: messageId, text: quote }),
    cognitionMessageSourceRef(conversationId, { id: terminalId, text: terminalText }),
  ];
  const sourceOrigin = { version: 1 as const, kind: 'conversation_turn' as const, assistantId, workspaceId: null,
    conversationId, runId, turnId, terminalMessageId: terminalId };
  const proof = { pipeline: 'conversation_turn' as const, captureId, sourceOrigin, messageIds: [messageId, terminalId],
    valueJudgment: { eligible: true as const, reason: 'Synthetic fixture evidence for a reusable requirement.',
      evidence: [{ messageId, sourceId, quote, role: 'user' as const }], judgedAt: now, summaryDigest: captureSummaryDecisionDigest(summary) },
    extractionCompletedAt: now };
  await writeRecallJsonRecord(userId, 'captures', captureId, { schemaVersion: 2, ownerId: userId, id: captureId,
    taxonomyVersion: 2, conversationId, terminalRunId: runId, anchorMessageId: messageId,
    messageIds: [messageId, terminalId], status: 'extracting', visibility: 'visible', screeningStatus: 'qualified',
    executionPolicy: 'turn', reviewDay: now.slice(0, 10), attempt: 1,
    candidateIds: Array.isArray(existingCapture?.candidateIds) ? existingCapture.candidateIds : [],
    createdAt: existingCapture?.createdAt || now, updatedAt: now, contextSummary: summary,
    valueJudgment: proof.valueJudgment, extractionCompletedAt: now, sourceOrigin });
  const refs = normalizeCognitionSourceRefsForWrite(syntheticRefs);
  return { ...input, captureKey: input.captureKey || `fixture-turn-${identity}`,
    captureProvenance: proof, sourceRefs: refs, evidenceRefs: refs,
    scopePolicy: { agentIds: [assistantId] } };
}

export async function markFixtureCaptureReady(userId: string, candidate: RecallCandidateRecord): Promise<void> {
  if (!candidate.captureProvenance) throw new Error('fixture candidate must have capture provenance');
  const { updateRecallJsonRecord } = await import('../../src/main/features/recall/store');
  await updateRecallJsonRecord(userId, 'captures', candidate.captureProvenance.captureId, current => {
    if (!current || current.ownerId !== userId) throw new Error('fixture capture not found');
    return { ...current, candidateIds: [...new Set([...(current.candidateIds as string[]), candidate.id])],
      status: 'review_ready', writingCandidateId: undefined, updatedAt: new Date().toISOString() };
  });
}

export async function createNightlyCandidateFixture(userId: string, input: SaveRecallCandidateInput): Promise<RecallCandidateRecord> {
  const prepared = await prepareNightlyCandidateInput(userId, input);
  const { saveRecallCandidate } = await import('../../src/main/features/recall/candidate-service');
  const candidate = await saveRecallCandidate(userId, prepared);
  const captureProvenance = candidate.captureProvenance || prepared.captureProvenance;
  if (!captureProvenance) throw new Error('fixture candidate must have capture provenance');
  await markFixtureCaptureReady(userId, { ...candidate, captureProvenance });
  return candidate;
}

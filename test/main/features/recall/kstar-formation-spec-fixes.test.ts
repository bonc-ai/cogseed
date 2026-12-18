import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { UID, seedKstarFormation, formationInput } from '../../../helpers/kstar-formation-fixture';
let tmp: string, previous: string | undefined;
beforeEach(() => { vi.resetModules(); tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kstar-spec-fix-')); previous = process.env.COGSEED_WORKSPACE_ROOT; process.env.COGSEED_WORKSPACE_ROOT = tmp; });
afterEach(async () => {
  vi.restoreAllMocks();
  await (await import('../../../helpers/drain-main-runtime')).drainMainRuntimeForTest(UID);
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT; else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(tmp, { recursive: true, force: true });
});
function deferred() { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; }
async function persistRefs(f: Awaited<ReturnType<typeof seedKstarFormation>>, owner: string, refs: any[]) {
  if (owner === 'episode') await (await import('../../../../src/main/features/kstar/episode-store')).replaceKstarJsonRecord(UID, 'episodes', { ...f.episode, evidenceRefs: refs });
  else if (owner === 'review') await (await import('../../../../src/main/features/kstar/review-service')).saveKstarReviewRecord(UID, { ...f.review, evidenceRefs: refs });
  else await (await import('../../../../src/main/features/recall/store')).updateRecallJsonRecord(UID, 'projections', f.episode.projectionId!, row => ({ ...row!, sourceRefs: refs }));
}
describe('KSTAR stored evidence before deduplication', () => {
  it('keeps catalogue fallback read-only inside the actual chat queue while retaining ordinary backfill', async () => {
    const f = await seedKstarFormation();
    const storage = await import('../../../../src/main/storage');
    const chats = await import('../../../../src/main/features/chats');
    const catalogue = await import('../../../../src/main/features/recall/source-catalog');
    const writes = vi.spyOn(storage, 'writeJson');
    const refs = [{ kind: 'artifact_file' as const, subtype: 'context_file' as const, taxonomyVersion: 2 as const, id: 'ctx-not-found' }];
    const read = () => catalogue.readCognitionSourceBaselines(UID, refs, { readOnlyConversations: true });
    expect(await read()).toEqual(new Map());
    expect(writes).not.toHaveBeenCalled();
    await chats.withConversationSourceConsistency(UID, [f.conversation.conversation_id], async () => { expect(await read()).toEqual(new Map()); });
    expect(writes).not.toHaveBeenCalled();
    await chats.listConversations(UID);
    expect(writes).toHaveBeenCalled();
  });

  it('validates each excerpt of the same message before combining references', async () => {
    const f = await seedKstarFormation();
    // The requirement already owns the full original message. Cite a separate
    // message twice so the two excerpts are its only source bindings.
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
    const note = { id: 'msg-evidence', ts: f.conversation.created_at, from: 'user',
      to: ['commander'], text: 'Include a verification checklist.' };
    await appendJsonlAtomic(f.layout.messageFile, note);
    const source = cognitionMessageSourceRef(f.conversation.conversation_id, note);
    const excerpt = (start: number, end: number) => ({
      ...source, locator: { ...source.locator!, range: { start, end } },
    });
    const first = excerpt(0, 7);
    const second = excerpt(10, 16);
    await persistRefs(f, 'episode', [first, second]);
    const { captureKstarFormationSource } = await import('../../../../src/main/features/recall/kstar-formation-provenance');
    const capture = () => captureKstarFormationSource(UID, {
      cardId: f.card.id, episodeId: f.episode.id, reviewId: f.review.id,
      target: 'ontology', expectedAttempt: 1, expectedFingerprint: f.card.fingerprint,
    });
    const captured = await capture();
    expect(captured.sourceRefs).toContainEqual(f.source);
    expect(captured.sourceRefs.filter(ref => ref.id === source.id)).toMatchObject([excerpt(0, 16)]);

    for (const invalid of [excerpt(10, 10000), { ...second, sourceVersion: 'stale' }]) {
      await persistRefs(f, 'episode', [first, invalid]);
      await expect(capture()).rejects.toThrow(/source evidence unavailable or changed/);
    }
  });

  it('holds raw message IDs with conflicting metadata or declared outside the verified group episode', async () => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const raw = { kind: 'conversation', subtype: 'message', taxonomyVersion: 2, id: f.source.locator!.messageId };
    for (const invalid of [{ ...raw, sourceVersion: 'stale' }, { ...raw, scope: 'personal' }, { ...raw, id: f.source.id }]) {
      await persistRefs(f, 'episode', [...f.episode.evidenceRefs, invalid]);
      await expect(formationInput(f)).rejects.toThrow(/locator|message_unavailable/);
    }
    await persistRefs(f, 'episode', [...f.episode.evidenceRefs, raw]);
    await expect(formationInput(f)).resolves.toHaveProperty('kstarProvenance.sourceOrigin');
    for (const owner of ['review', 'projection']) {
      await persistRefs(f, owner, [f.source, raw]);
      await expect(formationInput(f)).rejects.toThrow(/locator/);
      await persistRefs(f, owner, [f.source]);
    }
  });

  it.each(['episode', 'review', 'projection'])('blocks $owner message binding without a locator before catalogue fallback', async owner => {
    const f = await seedKstarFormation();
    const { locator: _locator, ...unlocated } = f.source;
    await persistRefs(f, owner, [unlocated]);
    const catalogue = await import('../../../../src/main/features/recall/source-catalog');
    const fallback = vi.spyOn(catalogue, 'readCognitionSourceBaselines').mockRejectedValue(new Error('unexpected catalogue fallback'));
    await expect(formationInput(f)).rejects.toThrow(/locator/);
    expect(fallback).not.toHaveBeenCalled();
  });

  it.each(['episode', 'review', 'projection'].flatMap(owner => [false, true].map(sameList => ({ owner, sameList }))))('rejects $owner unlocated session version conflict (same list: $sameList)', async ({ owner, sameList }) => {
    const f = await seedKstarFormation();
    const good = { kind: 'conversation' as const, subtype: 'session' as const, taxonomyVersion: 2 as const,
      id: f.conversation.conversation_id, scope: 'conversation' as const, sourceVersion: f.conversation.updated_at };
    await persistRefs(f, owner, [f.source, good]);
    await expect(formationInput(f)).resolves.toHaveProperty('kstarProvenance.sourceRevision');
    const bad = { ...good, sourceVersion: 'stale-session-version' };
    await persistRefs(f, owner, sameList ? [f.source, good, bad] : [f.source, bad]);
    await expect(formationInput(f)).rejects.toThrow(/source|evidence|binding|version/i);
  });

  it.each(['episode', 'review', 'projection'].flatMap(owner => ['version', 'locator', 'malformed locator'].flatMap(conflict => [false, true].map(sameList => ({ owner, conflict, sameList })))))('rejects $owner $conflict conflict (same list: $sameList)', async ({ owner, conflict, sameList }) => {
    const f = await seedKstarFormation();
    const bad = conflict === 'version' ? { ...f.source, sourceVersion: 'sha256:' + 'a'.repeat(64) }
      : { ...f.source, locator: { ...f.source.locator!, messageId: conflict === 'locator' ? 'different-message' : '../bad' } };
    await persistRefs(f, owner, sameList ? [f.source, bad] : [bad]);
    await expect(formationInput(f)).rejects.toThrow(/source|evidence|binding|locator/i);
    expect(await (await import('../../../../src/main/features/recall/candidate-service')).listRecallCandidates(UID)).toEqual([]);
  });
});

// Pause only the call into actual candidate storage, after bottom source verification.
// The save itself and all source mutations are production APIs. Owner instrumentation
// observes the existing queue/line mutexes, avoiding timing-based pending assertions.
const races = [
  ...['requirement', 'episode', 'review', 'projection'].map(owner => ({ owner, mutation: 'message' })),
  ...['requirement', 'review'].flatMap(owner => ['project', 'workspace', 'conversation deletion'].map(mutation => ({ owner, mutation }))),
];
describe('KSTAR final save shares actual source owners', () => {
  it.each(races)('fences $owner parent $mutation after final source read', async ({ owner, mutation }) => {
    const f = await seedKstarFormation({ formalGroupSource: true });
    const chats = await import('../../../../src/main/features/chats');
    const storage = await import('../../../../src/main/storage');
    const layoutApi = await import('../../../../src/main/util/project-layout');
    const store = await import('../../../../src/main/features/recall/store');
    const group = await import('../../../../src/main/features/group_chat');
    const guard = await import('../../../../src/main/features/cogseed_backend/conversation-operation-guard');
    let cid = f.conversation.conversation_id, mid = f.source.locator!.messageId;
    if (owner === 'episode') {
      // Episodes can only freeze messages from their own run. Delete the
      // assistant's formal delivery, distinct from the requirement message.
      await persistRefs(f, 'review', [f.source]);
      mid = f.episode.evidenceRefs.find(ref => ref.locator && ref.locator.messageId !== mid)!.locator!.messageId;
    } else if (owner !== 'requirement') {
      cid = `gconv-evidence-${owner}`; mid = `msg-evidence-${owner}`;
      const layout = layoutApi.conversationLayout(UID, cid, null);
      const { personal_bot_agent_id: _bot, ...ordinary } = f.conversation;
      const conversation = { ...ordinary, conversation_id: cid, session_id: `gconv-${cid}` };
      await storage.writeJson(layout.metaFile, conversation);
      await storage.writeJson(layout.indexFile, [f.conversation, conversation]);
      await storage.appendJsonlAtomic(layout.messageFile, { id: mid, ts: f.card.createdAt, from: 'user', text: 'Additional persisted evidence.', to: ['commander'] });
      const { cognitionMessageSourceRef } = await import('../../../../src/main/features/recall/source-locator');
      await persistRefs(f, owner, [f.source, cognitionMessageSourceRef(cid, { id: mid, text: 'Additional persisted evidence.' })]);
    }
    const input = await formationInput(f);
    if (cid !== f.conversation.conversation_id) {
      // Additional evidence participates in validation only. The task is
      // still the sole owner of the candidate's admitted source references.
      for (const refs of [input.sourceRefs, input.evidenceRefs]) {
        expect(refs).not.toContainEqual(expect.objectContaining({ locator: expect.objectContaining({ conversationId: cid }) }));
      }
    }
    const service = await import('../../../../src/main/features/recall/candidate-service');
    const reached = deferred(), release = deferred();
    const events: string[] = [], heldFiles = new Set<string>();
    let heldParents: string[] = [];
    const ownerApi = chats as typeof chats & { withConversationSourceConsistency?: (uid: string, ids: string[], work: () => Promise<unknown>) => Promise<unknown> };
    if (ownerApi.withConversationSourceConsistency) {
      const original = ownerApi.withConversationSourceConsistency;
      vi.spyOn(ownerApi, 'withConversationSourceConsistency').mockImplementation((uid, ids, work) => original(uid, ids, async () => {
        heldParents = ids;
        try { return await work(); } finally { heldParents = []; }
      }));
    }
    const lineLock = storage.withJsonlLineLock;
    vi.spyOn(storage, 'withJsonlLineLock').mockImplementation((file, work) => lineLock(file, async () => {
      heldFiles.add(file); try { return await work(); } finally { heldFiles.delete(file); }
    }));
    const update = store.updateRecallJsonRecord;
    vi.spyOn(store, 'updateRecallJsonRecord').mockImplementation(async (uid, collection, id, updater) => {
      if (collection !== 'candidates') return update(uid, collection, id, updater);
      reached.resolve(); await release.promise;
      const result = await update(uid, collection, id, updater); events.push('commit'); return result;
    });
    const save = service.saveRecallCandidate(UID, input);
    await Promise.race([reached.promise, save.then(() => { throw new Error('candidate save bypassed storage'); })]);
    let writer: Promise<unknown> | undefined;
    try {
      if (mutation === 'message') {
        const attempted = deferred(), rewrite = storage.rewriteJsonlRecords;
        vi.spyOn(storage, 'rewriteJsonlRecords').mockImplementation((file, transform) => {
          if (file === layoutApi.conversationMessageFile(UID, cid)) attempted.resolve();
          return rewrite(file, transform);
        });
        writer = group.deleteMessages(UID, cid, [mid]).then(result => { expect(result.ok).toBe(true); events.push('writer'); });
        await Promise.race([attempted.promise, writer.then(() => { throw new Error('message deletion bypassed rewrite'); })]);
      } else if (mutation === 'project') {
        writer = chats.updateConversationAtomic(UID, cid, row => { events.push('writer'); return { project_id: 'project-moved' }; });
      } else if (mutation === 'workspace') {
        // Personal bot chats cannot be moved by the space UI. Exercise a
        // metadata change through the actual index owner as for project moves.
        const move = owner === 'requirement'
          ? chats.updateConversationAtomic(UID, cid, () => ({ space_id: 'workspace-moved' }))
          : chats.setConversationSpace(UID, cid, 'workspace-moved');
        writer = move.then(result => { expect(result?.space_id).toBe('workspace-moved'); events.push('writer'); });
      } else {
        writer = chats.deleteConversation(UID, cid).then(result => { expect(result).toBe(true); events.push('writer'); });
        await expect.poll(() => guard.isCogSeedConversationDeletingOrDeleted(UID, cid)).toBe(true);
      }
      // Without participating ownership, drain the real writer before releasing
      // persistence: RED then records the actual stale-source commit ordering.
      if (!heldParents.includes(cid)) await writer;
      expect(events).toEqual([]);
      expect(heldFiles.has(layoutApi.conversationMessageFile(UID, cid))).toBe(true);
      expect(heldFiles.has(layoutApi.conversationMessageReadFile(UID, cid))).toBe(true);
    } finally { release.resolve(); await Promise.all([save, writer]); }
    expect(events).toEqual(['commit', 'writer']);
    expect(await service.listRecallCandidates(UID)).toHaveLength(1);
    await expect(service.saveRecallCandidate(UID, input)).rejects.toThrow(/source|scope|message|unavailable|projection/i);
  });
});

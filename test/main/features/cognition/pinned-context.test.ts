import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const UID = 'user-pinned-context';

describe('cognition/pinned-context — native @-mention pins (ONTOLOGY.md + SKILL.md)', () => {
  let tmpRoot: string;
  let prevWorkspaceRoot: string | undefined;

  beforeEach(() => {
    vi.resetModules();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pinned-ctx-'));
    prevWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
    process.env.COGSEED_WORKSPACE_ROOT = tmpRoot;
  });

  afterEach(() => {
    if (prevWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = prevWorkspaceRoot;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it('keeps staged pins invisible until messages.jsonl commits, resolves both ONTOLOGY.md and SKILL.md, and revokes idempotently', async () => {
    const { initActiveUser } = await import('../../../../src/main/features/users');
    initActiveUser({ defaultLocalId: UID });
    const { createOntologyMd, mutateOntologyMd } = await import('../../../../src/main/features/cognition/ontology-md/store');
    const { createCustomSkillForUser } = await import('../../../../src/main/features/skills');
    const { markSkillCognitionForUser } = await import('../../../../src/main/features/cognition/skill-home');
    const { createConversation } = await import('../../../../src/main/features/chats');
    const { conversationMessageFile } = await import('../../../../src/main/util/project-layout');
    const { appendJsonlAtomic } = await import('../../../../src/main/storage');
    const {
      prepareComposerPins,
      listConversationPinnedAssets,
      revokePinnedContext,
      resolveConversationPinnedContext,
    } = await import('../../../../src/main/features/cognition/pinned-context');

    await createOntologyMd(UID, { id: 'personal', title: '个人本体', scope: 'personal', access: 'task', actor: 'user' });
    await mutateOntologyMd(UID, 'personal', {
      kind: 'upsertRule',
      title: '结论先行',
      body: '所有对外汇报第一段必须给出核心结论。',
    }, { actor: 'user' });

    const createdSkill = createCustomSkillForUser(UID, 'brief-writer', {
      name: 'Brief Writer',
      description: 'Write concise executive briefs.',
      body: '# Brief Writer\n\nAlways lead with 3 bullet points.',
    });
    expect(createdSkill).toBeTruthy();
    await markSkillCognitionForUser(UID, 'brief-writer', { include: true });

    const cid = 'cid-pins-1';
    await createConversation(UID, { conversationId: cid, agentId: 'bot-a', personalBotAgentId: 'bot-a', title: 'Pins Test' });

    const prepared = await prepareComposerPins(UID, {
      cid,
      agentId: 'bot-a',
      runId: 'run-pin-1',
      messageId: 'msg-pin-1',
      requestId: 'req-pin-1',
      assetIds: ['md-rule:personal:结论先行', 'skill-brief-writer'],
    });
    await prepared.stage(() => true);

    // Crash-safe invariant: staged pin MUST stay invisible before messages.jsonl commits!
    expect(await listConversationPinnedAssets(UID, cid)).toEqual([]);

    // Commit matching user message into messages.jsonl
    await appendJsonlAtomic(conversationMessageFile(UID, cid), {
      id: 'msg-pin-1',
      ts: new Date().toISOString(),
      from: 'user',
      to: ['bot-a'],
      text: '按这些规范写一份简报',
      run_id: 'run-pin-1',
      action_request_id: 'req-pin-1',
      projection_receipt: prepared.receipt,
    });

    const listed = await listConversationPinnedAssets(UID, cid);
    expect(listed).toHaveLength(2);
    expect(listed.map((i) => i.title)).toEqual(expect.arrayContaining(['结论先行', 'brief-writer']));

    const resolved = await resolveConversationPinnedContext(UID, cid, { agentId: 'bot-a', taskRunId: 'turn-1' });
    expect(resolved.citations).toHaveLength(2);
    expect(resolved.citations.map((c) => c.home).sort()).toEqual(['ontology', 'skill']);
    expect(resolved.promptBlock).toContain('结论先行');
    expect(resolved.promptBlock).toContain('brief-writer');
    expect(resolved.pointerLines).toContain('skill: brief-writer');

    // Idempotent batch revocation clears visibility for future turns.
    const rev1 = await revokePinnedContext(UID, prepared.receipt.projectionId);
    const rev2 = await revokePinnedContext(UID, prepared.receipt.projectionId);
    expect(rev1.status).toBe('revoked');
    expect(rev2.status).toBe('revoked');
    expect(await listConversationPinnedAssets(UID, cid)).toEqual([]);
    expect((await resolveConversationPinnedContext(UID, cid, { agentId: 'bot-a' })).citations).toEqual([]);
  });

  it('migrates legacy user_pinned projections one-shot preserving exact proj-* IDs and returns empty title for deleted targets', async () => {
    const { userCloudRoot } = await import('../../../../src/main/paths');
    const {
      ensurePinnedContextMigrated,
      listConversationPinnedAssets,
      resetPinnedContextMigrationCache,
    } = await import('../../../../src/main/features/cognition/pinned-context');

    const legacyDir = path.join(userCloudRoot(UID), 'recall', 'records', 'projections');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'proj-legacy-pin-1.json'), JSON.stringify({
      schemaVersion: 2,
      ownerId: UID,
      id: 'proj-legacy-pin-1',
      conversationId: 'cid-old-pin',
      taskRunId: 'run-old-1',
      authorization: 'user_confirmed',
      purpose: 'user_pinned',
      status: 'confirmed',
      assetIds: ['md-rule:personal:已删除规则'],
      assetVersions: { 'md-rule:personal:已删除规则': '3' },
      createdAt: '2026-11-20T10:00:00.000Z',
    }));

    const first = await ensurePinnedContextMigrated(UID);
    expect(first.migrated).toBe(1);
    const listed = await listConversationPinnedAssets(UID, 'cid-old-pin');
    expect(listed).toEqual([
      {
        projectionId: 'proj-legacy-pin-1',
        assetId: 'md-rule:personal:已删除规则',
        title: '', // Deleted target NEVER exposes raw internal ID
        version: '3',
      },
    ]);

    resetPinnedContextMigrationCache(UID);
    expect((await ensurePinnedContextMigrated(UID)).migrated).toBe(0);
  });
});

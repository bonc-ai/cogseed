import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

// The local CLI probe spawns processes in production. P1-A only needs its
// host answer; the test fixes it and can make the read fail on purpose.
const cliProbe = vi.hoisted(() => ({
  entries: [] as Array<{ type: string; available: boolean }>,
  throws: false,
}));
vi.mock('../../../src/main/features/local_agents/registry', () => ({
  detectAll: async () => {
    if (cliProbe.throws) throw new Error('cli probe failed');
    return cliProbe.entries;
  },
}));

const UID = 'ds01-user';
let root = '';
let previous: string | undefined;

beforeEach(() => {
  vi.resetModules();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ds01-availability-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  cliProbe.entries = [];
  cliProbe.throws = false;
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
});

async function activateUser(): Promise<void> {
  (await import('../../../src/main/features/users')).activateUser(UID);
}

async function writeAgent(agentId: string, spec: Record<string, unknown> = {}): Promise<void> {
  const paths = await import('../../../src/main/paths');
  const dir = paths.agentDir(UID, agentId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(paths.agentDefinitionFile(UID, agentId), JSON.stringify({
    agent_id: agentId,
    name: String(spec.name || agentId),
    description: 'Synthetic availability agent',
    workflow: '',
    created_at: '2026-12-02T00:00:00.000Z',
    updated_at: '2026-12-02T00:00:00.000Z',
    ...spec,
  }), 'utf8');
}

async function availability(context: { conversationId?: string; spaceId?: string } = {}) {
  const mod = await import('../../../src/main/features/assistant-availability');
  return mod.listAssistantCollaborationAvailability(UID, context);
}

function candidate(result: Awaited<ReturnType<typeof availability>>, agentId: string) {
  return result.candidates.find((row) => row.agentId === agentId);
}

function listFiles(dir: string, base = ''): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...listFiles(path.join(dir, entry.name), rel));
    else out.push(rel);
  }
  return out;
}

/** Whole user-data snapshot: relative path -> sha256, including any backup a
 * migrating catalog read would create. */
function snapshotUserData(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rel of listFiles(dir)) {
    out[rel] = crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
  }
  return out;
}

describe('DS-01 assistant collaboration availability', () => {
  it('keeps native assistants available with connection/permission not required', async () => {
    await activateUser();
    await writeAgent('ag-native', { name: 'Native helper' });
    await writeAgent('ag-commander', { name: 'Commander draft', interaction_mode: 'management_only' });
    const result = await availability();
    const native = candidate(result, 'ag-native')!;
    expect(native).toMatchObject({
      kind: 'native',
      selectable: true,
      reasons: [],
      capability: { connection: 'not_required', permission: 'not_required' },
    });
    expect(native.primaryReason).toBeUndefined();
    expect(candidate(result, 'ag-commander'), 'management-only agents are not collaboration candidates').toBeUndefined();
    expect(candidate(result, 'commander')).toBeUndefined();
    expect(result.ownerAgentId).toBeUndefined();
  });

  it('explains a stopped assistant instead of dropping it from the picker', async () => {
    await activateUser();
    await writeAgent('ag-off', { name: 'Stopped Codex' });
    (await import('../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'ag-off', false);
    const result = await availability();
    expect(candidate(result, 'ag-off')).toMatchObject({
      selectable: false,
      reasons: ['disabled'],
      primaryReason: 'disabled',
      action: 'manage_agent',
      capability: { connection: 'not_required', permission: 'not_required' },
    });
  });

  it('reports an unverifiable external connection instead of claiming ready', async () => {
    await activateUser();
    await writeAgent('ag-codex', { name: 'Codex', runtime: { kind: 'cli', cli: 'codex' } });
    // Cold detection cache: a display query must not spawn every CLI, so the
    // install fact is unknown and the connection cannot be called ready.
    let result = await availability();
    expect(candidate(result, 'ag-codex')).toMatchObject({
      kind: 'external', selectable: false, reasons: ['unknown'],
      primaryReason: 'unknown', action: 'retry',
      capability: { connection: 'unknown', permission: 'not_required' },
    });
    // `missing`/`unready` and the bridge/peer mapping are covered by the pure
    // fact table below; the adapter never probes to invent a positive fact.
    cliProbe.throws = true;
    result = await availability();
    expect(candidate(result, 'ag-codex')).toMatchObject({
      selectable: false, reasons: ['unknown'], capability: { connection: 'unknown' },
    });
  });

  it('maps a dispatch-owner creator binding rejection to permission_denied only', async () => {
    await activateUser();
    await writeAgent('ag-creator', {
      name: 'Creator draft',
      creator_binding: {
        schemaVersion: 1,
        presetId: 'preset-ds01',
        version: '1.0.0',
        manifestDigest: `sha256:${'a'.repeat(64)}`,
        materializationRevision: 'rev-ds01',
      },
    });
    const result = await availability();
    expect(candidate(result, 'ag-creator')).toMatchObject({
      selectable: false,
      reasons: ['permission_denied'],
      primaryReason: 'permission_denied',
      action: 'review_permission',
      capability: { permission: 'denied' },
    });
  });

  it('marks internal assistants outside the bound conversation space and keeps the owner', async () => {
    await activateUser();
    await writeAgent('ag-in', { name: 'Inside' });
    await writeAgent('ag-out', { name: 'Outside' });
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, { name: 'DS-01 space', extra_agents: ['ag-in'] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const personal = await import('../../../src/main/features/personal_bot');
    const opened = await personal.openPersonalBotConversation(UID, { agentId: 'ag-in', mode: 'new', spaceId: created.space.space_id });
    const result = await availability({ conversationId: opened.conversation_id });
    expect(result.ownerAgentId).toBe('ag-in');
    expect(candidate(result, 'ag-in')).toMatchObject({ selectable: true, reasons: [] });
    expect(candidate(result, 'ag-out')).toMatchObject({
      selectable: false, reasons: ['outside_space'], primaryReason: 'outside_space', action: 'manage_space',
    });
  });

  it('keeps reason precedence and the other restrictions visible', async () => {
    await activateUser();
    await writeAgent('ag-out-off', { name: 'Outside and stopped' });
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, { name: 'DS-01 precedence', extra_agents: ['ag-native-seed'] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    await writeAgent('ag-native-seed', { name: 'Seed' });
    (await import('../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'ag-out-off', false);
    const personal = await import('../../../src/main/features/personal_bot');
    const opened = await personal.openPersonalBotConversation(UID, { agentId: 'ag-native-seed', mode: 'new', spaceId: created.space.space_id });
    const result = await availability({ conversationId: opened.conversation_id });
    expect(candidate(result, 'ag-out-off')).toMatchObject({
      reasons: ['disabled', 'outside_space'],
      primaryReason: 'disabled',
      action: 'manage_agent',
    });
  });

  it('refuses a conversation from another account or an unknown id', async () => {
    await activateUser();
    await writeAgent('ag-native');
    const personal = await import('../../../src/main/features/personal_bot');
    const opened = await personal.openPersonalBotConversation(UID, { agentId: 'ag-native', mode: 'new' });
    const mod = await import('../../../src/main/features/assistant-availability');
    await expect(mod.listAssistantCollaborationAvailability('other-user', { conversationId: opened.conversation_id }))
      .rejects.toThrow(/conversation unavailable/);
    await expect(mod.listAssistantCollaborationAvailability(UID, { conversationId: 'cid_does_not_exist' }))
      .rejects.toThrow(/conversation unavailable/);
    await expect(mod.listAssistantCollaborationAvailability(UID, { conversationId: 'not a cid' }))
      .rejects.toThrow(/invalid conversation id/);
  });

  it('is a read-only projection: no migration, backup, conversation, pin, grant or enable write', async () => {
    await activateUser();
    // A real legacy shape: `kind:'cli'` would be migrated to `p3394-gateway`
    // by the ordinary catalog loader. Availability must not trigger it.
    await writeAgent('ag-native');
    await writeAgent('ag-codex', { runtime: { kind: 'cli', cli: 'codex' } });
    cliProbe.entries = [{ type: 'codex', available: false }];
    const userDir = path.join(root, UID);
    const before = snapshotUserData(userDir);
    await availability();
    await availability();
    expect(snapshotUserData(userDir)).toEqual(before);
  });

  it('refuses an explicitly provided space that cannot be verified instead of widening to global', async () => {
    await activateUser();
    await writeAgent('ag-native');
    const mod = await import('../../../src/main/features/assistant-availability');
    await expect(mod.listAssistantCollaborationAvailability(UID, { spaceId: 'sp_missing' }))
      .rejects.toThrow(/space unavailable/);
    await expect(mod.listAssistantCollaborationAvailability(UID, { spaceId: 42 as unknown as string }))
      .rejects.toThrow(/invalid availability spaceId/);
    await expect(mod.listAssistantCollaborationAvailability(UID, { conversationId: 7 as unknown as string }))
      .rejects.toThrow(/invalid availability conversationId/);
    // A valid, actively empty configuration keeps the original global rule.
    const spaces = await import('../../../src/main/features/spaces');
    const empty = await spaces.createSpace(UID, { name: 'DS-01 empty space' });
    expect(empty.ok).toBe(true);
    if (!empty.ok) return;
    const result = await mod.listAssistantCollaborationAvailability(UID, { spaceId: empty.space.space_id });
    expect(candidate(result, 'ag-native')).toMatchObject({ selectable: true, reasons: [] });
  });

  it('keeps a bound conversation on its host space and never trusts a replacement space', async () => {
    await activateUser();
    await writeAgent('ag-in', { name: 'Inside' });
    await writeAgent('ag-out', { name: 'Outside' });
    const spaces = await import('../../../src/main/features/spaces');
    const restricted = await spaces.createSpace(UID, { name: 'DS-01 restricted', extra_agents: ['ag-in'] });
    const other = await spaces.createSpace(UID, { name: 'DS-01 other', extra_agents: ['ag-out'] });
    expect(restricted.ok && other.ok).toBe(true);
    if (!restricted.ok || !other.ok) return;
    const chats = await import('../../../src/main/features/chats');
    // An ordinary conversation bound to the restricted space: the renderer
    // claims `other`, which must not replace the host space.
    const conversation = await chats.createConversation(UID, { title: 'DS-01 plain', spaceId: restricted.space.space_id });
    const mod = await import('../../../src/main/features/assistant-availability');
    const result = await mod.listAssistantCollaborationAvailability(UID, {
      conversationId: conversation.conversation_id,
      spaceId: other.space.space_id,
    });
    expect(result.spaceId).toBe(restricted.space.space_id);
    expect(candidate(result, 'ag-in')).toMatchObject({ selectable: true, reasons: [] });
    expect(candidate(result, 'ag-out')).toMatchObject({ primaryReason: 'outside_space' });
  });

  it('marks every candidate unknown when the bound space record cannot be read', async () => {
    await activateUser();
    await writeAgent('ag-in');
    const spaces = await import('../../../src/main/features/spaces');
    const created = await spaces.createSpace(UID, { name: 'DS-01 vanishing', extra_agents: ['ag-in'] });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const chats = await import('../../../src/main/features/chats');
    const conversation = await chats.createConversation(UID, { title: 'DS-01 vanishing', spaceId: created.space.space_id });
    const paths = await import('../../../src/main/paths');
    fs.rmSync(paths.spaceMetaFile(UID, created.space.space_id), { force: true });
    const result = await availability({ conversationId: conversation.conversation_id });
    for (const row of result.candidates) {
      expect(row.selectable, `${row.agentId} must not be selectable without a readable bound space`).toBe(false);
      expect(row.reasons).toContain('unknown');
    }
  });

  it('applies the personal-bot space rule to external members and keeps ordinary conversations on their route', async () => {
    await activateUser();
    await writeAgent('ag-owner', { name: 'Owner' });
    await writeAgent('ag-codex', { name: 'Codex', runtime: { kind: 'cli', cli: 'codex' } });
    cliProbe.entries = [{ type: 'codex', available: true }];
    const spaces = await import('../../../src/main/features/spaces');
    const space = await spaces.createSpace(UID, { name: 'DS-01 personal space', extra_agents: ['ag-owner'] });
    expect(space.ok).toBe(true);
    if (!space.ok) return;
    const personal = await import('../../../src/main/features/personal_bot');
    const bound = await personal.openPersonalBotConversation(UID, { agentId: 'ag-owner', mode: 'new', spaceId: space.space.space_id });
    const boundResult = await availability({ conversationId: bound.conversation_id });
    expect(boundResult.ownerAgentId).toBe('ag-owner');
    // personal_bot_collaboration.assertMembers applies the space to every
    // member, so an out-of-space CLI cannot be offered for a personal bot.
    expect(candidate(boundResult, 'ag-codex')).toMatchObject({
      selectable: false,
      reasons: expect.arrayContaining(['outside_space']),
      primaryReason: 'outside_space',
    });
    // The same external agent in an ordinary conversation keeps the existing
    // exemption: the space only constrains internal assistants there.
    const chats = await import('../../../src/main/features/chats');
    const plain = await chats.createConversation(UID, { title: 'DS-01 ordinary', spaceId: space.space.space_id });
    const plainResult = await availability({ conversationId: plain.conversation_id });
    expect(candidate(plainResult, 'ag-codex')?.reasons || []).not.toContain('outside_space');
  });

  it('maps connection facts through the owning bridge/peer/system rules', async () => {
    const mod = await import('../../../src/main/features/assistant-availability');
    const map = mod.availabilityConnectionState;
    const base = {
      external: true, route: 'local-cli' as const, cli: 'installed' as const,
      bridge: 'same_account' as const, accountValid: true, hub: true,
      branch: 'conversation' as const, conversationBinding: true, hostOutbox: false,
      peer: 'online' as const,
    };
    expect(map({ ...base, external: false })).toBe('not_required');
    expect(map({ ...base, cli: 'missing' })).toBe('unready');
    expect(map({ ...base, cli: 'unknown' })).toBe('unknown');
    expect(map({ ...base, bridge: 'absent' })).toBe('unknown');
    expect(map({ ...base, bridge: 'other_account' })).toBe('unready');
    expect(map({ ...base, accountValid: false })).toBe('unready');
    expect(map({ ...base, hub: false })).toBe('unready');
    expect(map({ ...base, conversationBinding: false })).toBe('unready');
    // Legal host-outbox bridge without conversation binding: capability comes
    // from findHostExecution/authorize instead.
    expect(map({ ...base, branch: 'host-outbox', conversationBinding: false, hostOutbox: true })).toBe('ready');
    expect(map({ ...base, branch: 'host-outbox', conversationBinding: false, hostOutbox: false })).toBe('unready');
    expect(map({ ...base, peer: 'absent' })).toBe('unknown');
    expect(map({ ...base, peer: 'offline' })).toBe('unknown');
    expect(map(base)).toBe('ready');
    // A configured gateway node never needs a local CLI cache entry.
    expect(map({ ...base, route: 'gateway', cli: 'unknown' })).toBe('ready');
  });

  it('keeps a malformed raw creator binding as a denial even though the display normalizer drops it', async () => {
    await activateUser();
    await writeAgent('ag-malformed', {
      name: 'Malformed creator',
      creator_binding: { notAProvenance: true },
    });
    const result = await availability();
    expect(candidate(result, 'ag-malformed')).toMatchObject({
      selectable: false,
      reasons: ['permission_denied'],
      primaryReason: 'permission_denied',
      action: 'review_permission',
      capability: { permission: 'denied' },
    });
  });

  it('keeps both a disabled state and a creator denial, with the stopped reason primary', async () => {
    await activateUser();
    await writeAgent('ag-off-creator', {
      name: 'Stopped creator',
      creator_binding: {
        schemaVersion: 1,
        presetId: 'preset-ds01',
        version: '1.0.0',
        manifestDigest: `sha256:${'b'.repeat(64)}`,
        materializationRevision: 'rev-ds01',
      },
    });
    (await import('../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'ag-off-creator', false);
    const result = await availability();
    expect(candidate(result, 'ag-off-creator')).toMatchObject({
      reasons: ['disabled', 'permission_denied'],
      primaryReason: 'disabled',
      action: 'manage_agent',
      capability: { permission: 'denied' },
    });
  });

  it('keeps a configured self-built gateway node and never lists an unconfigured one', async () => {
    await activateUser();
    await writeAgent('ag-self-node', { name: 'Self node', runtime: { kind: 'p3394-gateway', cli: 'my-own-node' } });
    await writeAgent('ag-same-name-a', { name: 'Duplicate name' });
    await writeAgent('ag-same-name-b', { name: 'Duplicate name' });
    cliProbe.entries = [{ type: 'my-own-node', available: false }];
    const result = await availability();
    expect(candidate(result, 'ag-self-node')).toBeTruthy();
    expect(candidate(result, 'my-own-node'), 'a node id is not itself an agent').toBeUndefined();
    expect(candidate(result, 'ag-same-name-a')?.agentId).toBe('ag-same-name-a');
    expect(candidate(result, 'ag-same-name-b')?.agentId).toBe('ag-same-name-b');
  });

  it('keeps a skill-only space restricted instead of widening every agent to global', async () => {
    await activateUser();
    await writeAgent('ag-native');
    // A real skill in the user catalog, no usable agent in the space.
    const skillDir = path.join(root, UID, 'cloud', 'skills', 'sk-ds01');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), ['---', 'name: ds01', 'description: test', '---', '', 'body'].join('\n'));
    const spaces = await import('../../../src/main/features/spaces');
    const space = await spaces.createSpace(UID, { name: 'DS-01 skill-only', extra_skills: ['sk-ds01'] });
    expect(space.ok).toBe(true);
    if (!space.ok) return;
    const mod = await import('../../../src/main/features/assistant-availability');
    const result = await mod.listAssistantCollaborationAvailability(UID, { spaceId: space.space.space_id });
    expect(candidate(result, 'ag-native')).toMatchObject({ selectable: false, primaryReason: 'outside_space' });
  });

  it('inspects the creator journal without replaying or compacting it', async () => {
    await activateUser();
    const paths = await import('../../../src/main/paths');
    const store = await import('../../../src/main/features/creator/store');
    const versionFile = paths.userCreatorPresetVersionFile(UID, 'preset-ds01', '1.0.0');
    fs.mkdirSync(path.dirname(versionFile), { recursive: true });
    fs.writeFileSync(versionFile, '{not json');
    const journal = paths.userCreatorOperationJournalFile(UID);
    const prepared = {
      schemaVersion: 1, recordType: 'prepared',
      operation: {
        schemaVersion: 1, operationId: 'op-ds01', createdAt: new Date().toISOString(),
        mutation: { kind: 'draft.save', draft: { draftId: 'draft-ds01' } },
        audit: {
          schemaVersion: 1, auditId: 'audit-ds01', event: 'draft.saved', createdAt: new Date().toISOString(),
          metadata: { manifestDigest: `sha256:${'c'.repeat(64)}` },
        },
      },
    };
    fs.writeFileSync(journal, JSON.stringify(prepared) + '\n');
    const before = snapshotUserData(path.join(root, UID));
    const inspection = await store.inspectCreatorPresetVersion(UID, 'preset-ds01', '1.0.0');
    expect(['recovery_pending', 'unreadable']).toContain(inspection.state);
    expect(snapshotUserData(path.join(root, UID))).toEqual(before);
    // The normal store flow still owns recovery (and rejects the corrupt
    // journal); inspection never took it over.
    await expect(store.recoverCreatorStoreOperations(UID)).rejects.toThrow();
    expect(fs.existsSync(journal)).toBe(true);
  });

  it('derives the external route from the publishing bridge, hub, account and peer boundary', async () => {
    await activateUser();
    await writeAgent('ag-gateway', { name: 'Own node', runtime: { kind: 'p3394-gateway', cli: 'my-own-node' } });
    const peer = { agent_id: 'my-own-node', online: true, endpoints: ['http://127.0.0.1:1'], disabled: false };
    const calls = { handle: 0, hub: 0, peers: 0, account: 0 };
    let invalid = false;
    let ownerUserId: string | undefined = UID;
    let bindSessionCid: unknown = () => {};
    let hubPresent = true;
    let peers = [peer];
    const transport = {
      getBridgeHandle: () => {
        calls.handle += 1;
        if (ownerUserId === null) return null;
        return {
          ownerUserId,
          assertCurrentAccount: () => { calls.account += 1; if (invalid) throw new Error('account changed'); },
          bindSessionCid,
        };
      },
      getOutboundHub: () => { calls.hub += 1; return hubPresent ? { authorize: async () => {}, findHostExecution: () => undefined } : null; },
      listPeers: () => { calls.peers += 1; return peers; },
    };
    const mod = await import('../../../src/main/features/assistant-availability');
    const rowOf = async () => (await mod.listAssistantCollaborationAvailability(UID, {}, { transport }))
      .candidates.find((item) => item.agentId === 'ag-gateway');
    expect(await rowOf()).toMatchObject({ selectable: true, capability: { connection: 'ready' } });
    expect(calls.account).toBeGreaterThan(0);
    invalid = true;
    expect(await rowOf()).toMatchObject({ selectable: false, capability: { connection: 'unready' } });
    invalid = false;
    ownerUserId = 'another-user';
    expect(await rowOf()).toMatchObject({ selectable: false, capability: { connection: 'unready' } });
    ownerUserId = UID;
    hubPresent = false;
    expect(await rowOf()).toMatchObject({ selectable: false, capability: { connection: 'unready' } });
    hubPresent = true;
    bindSessionCid = undefined;
    // Default conversation mode takes the conversation branch, which needs the
    // bind capability; the env0 host-outbox fallback is covered separately.
    expect(await rowOf()).toMatchObject({ selectable: false, capability: { connection: 'unready' } });
    hubPresent = false;
    expect(await rowOf()).toMatchObject({ selectable: false, capability: { connection: 'unready' } });
    hubPresent = true;
    bindSessionCid = () => {};
    peers = [];
    expect(await rowOf()).toMatchObject({ selectable: false, reasons: ['unknown'], capability: { connection: 'unknown' } });
    peers = [peer];
    ownerUserId = null as unknown as string;
    expect(await rowOf()).toMatchObject({ selectable: false, reasons: ['unknown'], capability: { connection: 'unknown' } });
    expect(calls.handle).toBeGreaterThan(0);
    expect(calls.hub).toBeGreaterThan(0);
    expect(calls.peers).toBeGreaterThan(0);
  });

  it('keeps one stable winner per gateway CLI, even when the winner is stopped', async () => {
    await activateUser();
    await writeAgent('ag-dup-a', { name: 'Dup A', runtime: { kind: 'p3394-gateway', cli: 'dup-node' } });
    await writeAgent('ag-dup-b', { name: 'Dup B', runtime: { kind: 'p3394-gateway', cli: 'dup-node' } });
    vi.resetModules();
    const mod = await import('../../../src/main/features/assistant-availability');
    let result = await mod.listAssistantCollaborationAvailability(UID, {});
    expect(candidate(result, 'ag-dup-a')).toBeTruthy();
    expect(candidate(result, 'ag-dup-b')).toBeUndefined();
    (await import('../../../src/main/features/component_enabled')).setAgentEnabled(UID, 'ag-dup-a', false);
    result = await mod.listAssistantCollaborationAvailability(UID, {});
    expect(candidate(result, 'ag-dup-a')).toMatchObject({ selectable: false, primaryReason: 'disabled' });
    expect(candidate(result, 'ag-dup-b')).toBeUndefined();
  });

  it('distinguishes a missing enable file from an unreadable one', async () => {
    await activateUser();
    await writeAgent('ag-native');
    const paths = await import('../../../src/main/paths');
    vi.resetModules();
    const mod = await import('../../../src/main/features/assistant-availability');
    expect(candidate(await mod.listAssistantCollaborationAvailability(UID, {}), 'ag-native')).toMatchObject({ selectable: true });
    const enabledFile = paths.userComponentEnabledFile(UID);
    fs.mkdirSync(path.dirname(enabledFile), { recursive: true });
    fs.writeFileSync(enabledFile, '{not json');
    expect(candidate(await mod.listAssistantCollaborationAvailability(UID, {}), 'ag-native')).toMatchObject({
      selectable: false, reasons: ['unknown'], capability: { permission: 'not_required' },
    });
    fs.writeFileSync(enabledFile, JSON.stringify({ version: 1, agents: { 'ag-native': false }, skills: {}, connectors: {} }));
    expect(candidate(await mod.listAssistantCollaborationAvailability(UID, {}), 'ag-native')).toMatchObject({
      selectable: false, primaryReason: 'disabled',
    });
  });

  // Simulating an unreadable file via permission bits is POSIX-only (Windows
  // chmod does not deny reads); the production classification is covered on POSIX.
  it.skipIf(process.platform === 'win32')('reports a creator I/O failure as unknown, not as a denial', async () => {
    await activateUser();
    const paths = await import('../../../src/main/paths');
    await writeAgent('ag-io', {
      name: 'IO creator',
      creator_binding: {
        schemaVersion: 1, presetId: 'preset-ds01-io', version: '1.0.0',
        manifestDigest: `sha256:${'d'.repeat(64)}`, materializationRevision: 'rev-ds01-io',
      },
    });
    const bindingFile = paths.userCreatorAgentBindingFile(UID, 'preset-ds01-io');
    fs.mkdirSync(path.dirname(bindingFile), { recursive: true });
    fs.writeFileSync(bindingFile, JSON.stringify({ schemaVersion: 1, presetId: 'preset-ds01-io', bindings: [] }, null, 2) + '\n');
    fs.chmodSync(bindingFile, 0o000);
    const result = await availability();
    fs.chmodSync(bindingFile, 0o644);
    expect(candidate(result, 'ag-io')).toMatchObject({
      selectable: false, reasons: ['unknown'], primaryReason: 'unknown', capability: { permission: 'unknown' },
    });
  });

  it('uses the original conversation/host-outbox route condition, including the env switch', async () => {
    await activateUser();
    await writeAgent('ag-gateway', { name: 'Own node', runtime: { kind: 'p3394-gateway', cli: 'my-own-node' } });
    const peer = { agent_id: 'my-own-node', online: true, endpoints: ['http://127.0.0.1:1'], disabled: false };
    const runWith = async (envValue: string | undefined, hasBind: boolean, hostOutbox: boolean) => {
      const previous = process.env.COGSEED_P3394_CONVERSATION;
      if (envValue === undefined) delete process.env.COGSEED_P3394_CONVERSATION;
      else process.env.COGSEED_P3394_CONVERSATION = envValue;
      const transport = {
        getBridgeHandle: () => ({ ownerUserId: UID, assertCurrentAccount: () => {}, ...(hasBind ? { bindSessionCid: () => {} } : {}) }),
        getOutboundHub: () => (hostOutbox
          ? { authorize: async () => {}, findHostExecution: () => undefined }
          : { authorize: async () => {} }),
        listPeers: () => [peer],
      };
      try {
        const mod = await import('../../../src/main/features/assistant-availability');
        const row = (await mod.listAssistantCollaborationAvailability(UID, {}, { transport }))
          .candidates.find((item) => item.agentId === 'ag-gateway');
        return row?.capability.connection;
      } finally {
        if (previous === undefined) delete process.env.COGSEED_P3394_CONVERSATION;
        else process.env.COGSEED_P3394_CONVERSATION = previous;
      }
    };
    // Default conversation mode without bindSessionCid: the original owner
    // still takes the conversation branch and refuses.
    expect(await runWith(undefined, false, true)).toBe('unready');
    expect(await runWith('1', false, true)).toBe('unready');
    // Explicit env0 without bind falls back to the legal host-outbox route.
    expect(await runWith('0', false, true)).toBe('ready');
    expect(await runWith('0', false, false)).toBe('unready');
    // env0 with bindSessionCid still uses the conversation branch and is ready.
    expect(await runWith('0', true, false)).toBe('ready');
  });
});

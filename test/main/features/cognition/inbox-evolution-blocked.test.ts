import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const uid = 'inbox-evolution-user';
let root: string;
let previous: string | undefined;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-inbox-evolution-'));
  previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  vi.resetModules();
});

afterEach(() => {
  if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

async function seedBlockedCard(id: string, reasons: string[]) {
  const cards = await import('../../../../src/main/features/kstar/evolution-card');
  const at = '2026-11-25T00:00:00.000Z';
  await cards.replaceEvolutionCard(uid, {
    schemaVersion: 1,
    ownerId: uid,
    id,
    requirementId: id.replace('kev-', ''),
    conversationId: 'c9a981fd6d37',
    status: 'blocked',
    riskClass: 'content',
    reviewIds: [],
    evidence: { episodeIds: [] },
    targets: [],
    attempts: [{
      attempt: 1, trigger: 'nightly_catchup', at, fingerprint: 'f',
      reviewIds: [], episodeIds: [], outcome: 'blocked', reasons, targets: [],
    }],
    createdAt: at,
    updatedAt: at,
  } as never);
}

describe('inbox blocked evolution cards', () => {
  it('lists a genuinely failed blocked card with a readable reason', async () => {
    await seedBlockedCard('kev-ksreq-failed', ['invalid_ontology_proposal']);
    const { listCognitionInbox } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    const item = items.find((entry) => entry.id === 'evolution-blocked:kev-ksreq-failed');
    expect(item).toMatchObject({
      kind: 'evolution_blocked',
      urgency: 'confirm',
      detail: '本体提案校验失败',
      actions: [],
    });
  });

  it('keeps a blocked card with no failure info as a no-detail reminder', async () => {
    await seedBlockedCard('kev-ksreq-unknown', []);
    const { listCognitionInbox } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    const item = items.find((entry) => entry.id === 'evolution-blocked:kev-ksreq-unknown');
    expect(item?.detail).toBe('无失败明细');
  });

  it('filters out no_review and no_episode blocked cards as no-input noise', async () => {
    await seedBlockedCard('kev-ksreq-noreview', ['no_review']);
    await seedBlockedCard('kev-ksreq-noepisode', ['no_episode']);
    await seedBlockedCard('kev-ksreq-failed', ['retry_exhausted']);
    const { listCognitionInbox } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    const ids = items.filter((entry) => entry.kind === 'evolution_blocked').map((entry) => entry.id);
    expect(ids).toEqual(['evolution-blocked:kev-ksreq-failed']);
  });

  it('does not surface non-blocked cards', async () => {
    const cards = await import('../../../../src/main/features/kstar/evolution-card');
    const at = '2026-11-25T00:00:00.000Z';
    await cards.replaceEvolutionCard(uid, {
      schemaVersion: 1, ownerId: uid, id: 'kev-ksreq-applied', requirementId: 'ksreq-applied',
      status: 'applied', riskClass: 'content', reviewIds: [], evidence: { episodeIds: [] },
      targets: [], attempts: [], createdAt: at, updatedAt: at,
    } as never);
    const { listCognitionInbox } = await import('../../../../src/main/features/cognition/inbox-adapter');
    const items = await listCognitionInbox(uid);
    expect(items.some((entry) => entry.kind === 'evolution_blocked')).toBe(false);
  });

  it('resolve treats evolution-blocked items as read-only', async () => {
    const { resolveCognitionInboxItem } = await import('../../../../src/main/features/cognition/inbox-adapter');
    await expect(resolveCognitionInboxItem(uid, { id: 'evolution-blocked:kev-ksreq-failed', action: 'reject' }))
      .rejects.toMatchObject({ code: 'unsupported_item_kind' });
  });
});
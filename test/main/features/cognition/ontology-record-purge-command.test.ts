import { describe, expect, it } from 'vitest';
import { applyOntologyCommand } from '../../../../src/main/features/cognition/ontology/commands';
import { validateOntologyDocument } from '../../../../src/main/features/cognition/ontology/model';

const now = '2026-01-01T00:00:00.000Z';
const marker = 'SYNTHETIC_PURGE_COMMAND_BODY';

function fixture() {
  const module = {
    id: 'mod1', kind: 'module' as const, version: 1, status: 'active' as const, access: 'task' as const,
    createdAt: now, updatedAt: now, source: { kind: 'user' as const, label: 'Synthetic' },
    name: 'Module', description: '', scope: { kind: 'personal' as const },
  };
  const rule = {
    id: 'rule1', kind: 'rule' as const, moduleId: 'mod1', version: 1, status: 'active' as const, access: 'task' as const,
    createdAt: now, updatedAt: now, source: { kind: 'user' as const, label: 'Synthetic' },
    name: marker, requirement: marker, strength: 'default' as const, condition: null,
    effect: { kind: 'note' as const }, exception: marker,
  };
  const peer = { ...rule, id: 'rule2', name: 'Peer rule', requirement: 'Peer requirement', exception: '' };
  return {
    doc: {
      schemaVersion: 1 as const, ownerId: 'user', revision: 1,
      records: { mod1: module, rule1: rule, rule2: peer },
      history: [
        { commandId: 'cmd0', revision: 1, intent: 'create', recordedAt: now, after: module },
        { commandId: 'cmd0', revision: 1, intent: 'create', recordedAt: now, after: rule },
        { commandId: 'cmd0', revision: 1, intent: 'create', recordedAt: now, after: peer },
      ],
      receipts: { cmd0: { commandId: 'cmd0', requestHash: 'a'.repeat(64), revision: 1, recordedAt: now, changedIds: ['mod1', 'rule1', 'rule2'] } },
    },
  };
}

describe('ontology purge command (对话内彻底删除)', () => {
  it('scrubs the record body and its history behind an archived tombstone', () => {
    const { doc } = fixture();
    expect(() => validateOntologyDocument(doc)).not.toThrow();
    const outcome = applyOntologyCommand(doc, {
      commandId: 'cmd-purge',
      expectedRevision: 1,
      actions: [{ intent: 'purge', recordId: 'rule1', expectedVersion: 1, sourceLabel: '用户明确要求彻底删除这条规则' }],
    }, now);

    const purged = outcome.document.records.rule1 as Record<string, unknown>;
    expect(purged).toMatchObject({ status: 'archived', name: '[已清除]', requirement: '', exception: '' });
    expect(JSON.stringify(outcome.document)).not.toContain(marker);
    expect(outcome.document.history.some(row => row.intent === 'purged')).toBe(true);
    expect((outcome.document.records.rule2 as Record<string, unknown>).name).toBe('Peer rule');
    expect(() => validateOntologyDocument(outcome.document)).not.toThrow();
  });

  it('refuses to purge an active structure record', () => {
    const { doc } = fixture();
    expect(() => applyOntologyCommand(doc, {
      commandId: 'cmd-purge-module',
      expectedRevision: 1,
      actions: [{ intent: 'purge', recordId: 'mod1', expectedVersion: 1, sourceLabel: '用户要求彻底删除整个模块' }],
    }, now)).toThrow(/archived before purge/);
  });
});

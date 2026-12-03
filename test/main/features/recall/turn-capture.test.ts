import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  getMessages: vi.fn(),
  readSettings: vi.fn(),
  saveCapture: vi.fn(),
  scheduleCapture: vi.fn(),
  countCaptures: vi.fn(),
}));

vi.mock('../../../../src/main/features/chats', () => ({
  getMessages: mocks.getMessages,
}));

vi.mock('../../../../src/main/features/recall/capture-settings', () => ({
  readRecallCaptureSettings: mocks.readSettings,
}));

vi.mock('../../../../src/main/features/recall/capture-service', () => ({
  saveNewRecallCapture: mocks.saveCapture,
  scheduleAdmittedRecallCapture: mocks.scheduleCapture,
  countRecallCapturesForDay: mocks.countCaptures,
}));

const messages = [
  { id: 'user-1', from: 'user', to: ['commander'], text: '你好', ts: '2026-12-02T01:00:00.000Z' },
  { id: 'commander-1', from: 'commander', to: ['user'], text: '你好。', ts: '2026-12-02T01:00:01.000Z' },
  { id: 'user-2', from: 'user', to: ['commander'], text: 'DFT 和 DTFT 的区别是什么？', ts: '2026-12-02T01:01:00.000Z' },
  { id: 'commander-2', from: 'commander', to: ['user'], text: 'DFT 是离散傅里叶变换，DTFT 是离散时间傅里叶变换。', ts: '2026-12-02T01:01:01.000Z' },
];

beforeEach(() => {
  vi.clearAllMocks();
  mocks.readSettings.mockResolvedValue({ enabled: true });
  mocks.getMessages.mockResolvedValue(messages);
  mocks.countCaptures.mockResolvedValue(0);
  const records = new Map<string, Record<string, unknown>>();
  mocks.saveCapture.mockImplementation(async (_userId: string, record: Record<string, unknown>) => {
    if (!records.has(String(record.id))) records.set(String(record.id), record);
    return records.get(String(record.id));
  });
  mocks.scheduleCapture.mockResolvedValue(undefined);
});

describe('conversation turn capture admission', () => {
  it('admits one deterministic capture from the last substantive user turn', async () => {
    const { admitConversationTurnCapture } = await import('../../../../src/main/features/recall/turn-capture');
    const input = {
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-1',
      terminalMessageId: 'commander-2',
    };
    const first = await admitConversationTurnCapture(input);
    const second = await admitConversationTurnCapture(input);
    expect(first).toMatchObject({ status: 'queued' });
    expect(second.captureId).toBe(first.captureId);
    expect(mocks.saveCapture).toHaveBeenCalledWith('alice', expect.objectContaining({
      executionPolicy: 'turn',
      terminalRunId: 'run-turn-1',
      messageIds: ['user-2', 'commander-2'],
    }));
    expect(mocks.scheduleCapture).toHaveBeenCalledWith('alice', first.captureId);
  });

  it('skips a trivial exchange without creating a capture', async () => {
    mocks.getMessages.mockResolvedValue(messages.slice(0, 2));
    const { admitConversationTurnCapture } = await import('../../../../src/main/features/recall/turn-capture');
    await expect(admitConversationTurnCapture({
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-trivial',
      terminalMessageId: 'commander-1',
    })).resolves.toEqual({ status: 'skipped', reason: 'trivial_exchange' });
    expect(mocks.saveCapture).not.toHaveBeenCalled();
  });

  it('skips a turn that already produced an explicit cognition save receipt', async () => {
    mocks.getMessages.mockResolvedValue(messages.map(message => message.id === 'commander-2'
      ? { ...message, cognition_save_receipts: [{ target: 'ontology', id: 'record-1', summary: 'saved', outcome: 'ontology-saved' }] }
      : message));
    const { admitConversationTurnCapture } = await import('../../../../src/main/features/recall/turn-capture');
    await expect(admitConversationTurnCapture({
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-saved',
      terminalMessageId: 'commander-2',
    })).resolves.toEqual({ status: 'skipped', reason: 'already_saved' });
  });

  it('defers when the daily turn capture budget is exhausted', async () => {
    mocks.countCaptures.mockResolvedValue(20);
    const { admitConversationTurnCapture } = await import('../../../../src/main/features/recall/turn-capture');
    await expect(admitConversationTurnCapture({
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-budget',
      terminalMessageId: 'commander-2',
    })).resolves.toEqual({ status: 'skipped', reason: 'budget_deferred' });
  });

  it('skips missing or non-completed terminal messages', async () => {
    const { admitConversationTurnCapture } = await import('../../../../src/main/features/recall/turn-capture');
    await expect(admitConversationTurnCapture({
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-missing',
      terminalMessageId: 'missing',
    })).resolves.toEqual({ status: 'skipped', reason: 'source_unavailable' });

    mocks.getMessages.mockResolvedValue(messages.map(message => message.id === 'commander-2'
      ? { ...message, terminal_status: 'failed' }
      : message));
    await expect(admitConversationTurnCapture({
      userId: 'alice',
      conversationId: 'gconv-turn',
      runId: 'run-turn-failed',
      terminalMessageId: 'commander-2',
    })).resolves.toEqual({ status: 'skipped', reason: 'not_completed' });
  });
});
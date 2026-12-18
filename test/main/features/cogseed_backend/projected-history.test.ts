import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const linkage = vi.hoisted(() => ({ tasks: [] as any[], fail: false, calls: 0 }));
vi.mock('../../../../src/main/features/cogseed_backend/task-store', async (original) => ({
  ...await original<typeof import('../../../../src/main/features/cogseed_backend/task-store')>(),
  listCogSeedTasks: async () => { linkage.calls++; if (linkage.fail) throw new Error('corrupt metadata'); return linkage.tasks; },
}));
const user = 'w3-history-user', cid = '1399edbb5755', actor = 'ecc7d75d6355';
const exec = 'cogseed-exec-741d199fd9d2';
const task = () => ({ ownerId: user, conversationId: cid, agentId: actor, taskId: 'cogseed-task-59b11a416384',
  executionId: exec, executionKind: 'cogseed-native', status: 'completed', groupChatRunId: 'run_ec74bc3dd72143000be465ac' });
const legacy = () => ({ id: 'reply', from: actor, turn_id: exec, run_id: 'run_ec74bc3dd72143000be465ac',
  text: '验收1128：42', process: [{ type: 'event', event: { stream: 'task.started' } },
    ...['验收', '1128', '：', '4', '2'].map(text => ({ type: 'progress', text }))] });
beforeEach(() => { linkage.tasks = [task()]; linkage.fail = false; linkage.calls = 0; });
describe('UI-only native legacy history compatibility', () => {
  it('keeps legacy submitted forms read-only without inventing recovery from a DTO flag', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const row = { id: 'legacy-form', form: { form_id: 'legacy', agent_id: actor, fields: [], submitted: true,
      values: { answer: 'confirmed' }, continuation_pending: true } };
    const result = await enrichProjectedHistory(user, cid, [row]);
    expect(result[0].form.submitted).toBe(true);
    expect(result[0].form.values).toEqual({ answer: 'confirmed' });
    expect(result[0].form).not.toHaveProperty('continuation_pending');
    expect(row.form.continuation_pending).toBe(true);
    expect(linkage.calls).toBe(0);
  });
  it('normalizes the exact linked sample in a DTO copy, preserving raw page and pagination positions', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const history = [legacy(), { ...legacy(), id: 'second' }];
    const before = JSON.stringify(history);
    const result = await enrichProjectedHistory(user, cid, history);
    expect(result).toHaveLength(history.length);
    expect(result.map(r => r.id)).toEqual(['reply', 'second']);
    expect(result[0]).toMatchObject({ text: '验收1128：42', process: [
      { type: 'event', event: { stream: 'runtime', data: { kind: 'task.started' } } },
    ] });
    expect(JSON.stringify(history)).toBe(before);
    expect(linkage.calls).toBe(1);
  });
  it.each(['ownerId', 'conversationId', 'agentId', 'executionId', 'executionKind'])('rejects a foreign or ordinary linkage: %s', async field => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    linkage.tasks = [{ ...task(), [field]: 'foreign' }];
    const raw = [legacy()];
    expect(await enrichProjectedHistory(user, cid, raw)).toEqual(raw);
  });
  it.each(['ambiguous', 'corrupt', 'missing', 'cli', 'run-conflict', 'shape-conflict', 'corrupt-event'])('keeps uncertain source evidence unchanged: %s', async mode => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const raw: any[] = [legacy()];
    if (mode === 'ambiguous') linkage.tasks.push({ ...task(), taskId: 'cogseed-task-conflict' });
    if (mode === 'corrupt') linkage.fail = true;
    if (mode === 'missing') linkage.tasks = [];
    if (mode === 'cli') linkage.tasks[0].localCli = { cli: 'codex' };
    if (mode === 'run-conflict') raw[0].run_id = 'another-run';
    if (mode === 'corrupt-event') raw[0].process.push({ type: 'event' });
    if (mode === 'shape-conflict') raw[0].process.push({ type: 'progress', text: 42 });
    expect(await enrichProjectedHistory(user, cid, raw)).toEqual(raw);
  });
  it('requires exact admitted continuation linkage, not a prefix', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    linkage.tasks[0].resumeRequestIds = ['req-resume'];
    const raw = [legacy(), { ...legacy(), turn_id: `${exec}-req-resume` }, { ...legacy(), turn_id: `${exec}-req-resume-forged` }];
    const result = await enrichProjectedHistory(user, cid, raw);
    expect(result[0].process).toHaveLength(1);
    expect(result[1].process).toHaveLength(1);
    expect(result[2]).toEqual(raw[2]);
  });
  it('keeps tools, errors, coordination, waits, partial body, and event-attached progress', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const extra = [
      { type: 'event', event: { stream: 'tool', data: { name: 'read_file', phase: 'end', isError: true, error: 'real error' } } },
      { type: 'event', event: { stream: 'task.waiting_user', data: { kind: 'task.completed', code: 'confirmation_required' } } },
      { type: 'event', event: { stream: 'coordination', data: { phase: 'waiting' } } },
      { type: 'progress', text: 'genuine progress', event: { stream: 'context', data: {} } },
    ];
    const raw = [{ ...legacy(), text: '验收1128：42', process: [...legacy().process, ...extra] }];
    const result = await enrichProjectedHistory(user, cid, raw);
    expect(result[0].text).toBe('验收1128：42');
    expect(result[0].process).toEqual([
      { type: 'event', event: { stream: 'runtime', data: { kind: 'task.started' } } }, extra[0],
      { type: 'event', event: { stream: 'runtime', data: { kind: 'task.waiting_user', code: 'confirmation_required' } } },
      extra[2], extra[3],
    ]);
  });
  it('keeps a partial native reply absent from a failed final body as one readable segment', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    linkage.tasks[0].status = 'failed';
    const raw = [{ ...legacy(), text: 'Runtime failed', process: [...legacy().process,
      { type: 'event', event: { stream: 'task.failed', data: { error: 'connection lost' } } }] }];
    const result = await enrichProjectedHistory(user, cid, raw);
    expect(result[0].process).toContainEqual({ type: 'progress', text: '验收1128：42' });
    expect(result[0].text).toBe('Runtime failed');
    expect(result[0].process).toContainEqual({ type: 'event', event: { stream: 'runtime', data: { kind: 'task.failed', error: 'connection lost' } } });
  });

  it('does not infer native origin from prefix, raw lifecycle alone, or text equality', async () => {
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    const raw = [
      { ...legacy(), from: 'ordinary-agent' },
      { ...legacy(), turn_id: 'cogseed-exec-lookalike' },
      { ...legacy(), process: [{ type: 'progress', text: '验收1128：42' }] },
    ];
    expect(await enrichProjectedHistory(user, cid, raw)).toEqual(raw);
  });
});

it('reads fixture task metadata without changing JSONL, projections, or raw history', async () => {
  // Real task-store validation, isolated from the account data directory.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w3-history-'));
  const previous = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = root;
  try {
    const paths = await import('../../../../src/main/features/cogseed_backend/paths');
    const actual = await vi.importActual<typeof import('../../../../src/main/features/cogseed_backend/task-store')>('../../../../src/main/features/cogseed_backend/task-store');
    const record = { ...task(), schemaVersion: 1, sessionId: 'cogseed-session-w3', runtimeSessionId: 'mruntime-w3',
      requestId: 'req-w3', task: 'fixture', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z' };
    const taskFile = paths.cogseedTaskFile(user, record.taskId);
    fs.mkdirSync(path.dirname(taskFile), { recursive: true });
    fs.writeFileSync(taskFile, JSON.stringify(record));
    const jsonl = path.join(root, 'source.jsonl'); fs.writeFileSync(jsonl, JSON.stringify(legacy()) + '\n');
    const projection = paths.cogseedTaskProjectionFile(user, record.taskId);
    fs.mkdirSync(path.dirname(projection), { recursive: true }); fs.writeFileSync(projection, '{"sentinel":true}');
    const before = [taskFile, jsonl, projection].map(p => fs.readFileSync(p));
    linkage.tasks = await actual.listCogSeedTasks(user);
    const { enrichProjectedHistory } = await import('../../../../src/main/features/cogseed_backend/projected-history');
    expect((await enrichProjectedHistory(user, cid, [JSON.parse(fs.readFileSync(jsonl, 'utf8'))]))[0].process).toHaveLength(1);
    [taskFile, jsonl, projection].forEach((p, i) => expect(fs.readFileSync(p)).toEqual(before[i]));
  } finally {
    if (previous === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
    else process.env.COGSEED_WORKSPACE_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const user = 'event-replay-fixture';
let root: string;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-replay-'));
  vi.stubEnv('COGSEED_WORKSPACE_ROOT', root);
  vi.resetModules();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

async function seed(length: number) {
  const store = await import('../../../../src/main/features/cogseed_backend/task-store');
  const paths = await import('../../../../src/main/features/cogseed_backend/paths');
  const { task } = await store.createCogSeedTask(user, { task: 'Long task', requestId: 'req-long-task' });
  const file = paths.cogseedTaskEventsFile(user, task.taskId);
  const first = JSON.parse(fs.readFileSync(file, 'utf8'));
  const lines = [JSON.stringify(first)];
  for (let i = 2; i <= length; i++) {
    const type = i === length ? 'task.completed' : i % 2 === 0 ? 'tool.started' : 'tool.finished';
    lines.push(JSON.stringify({ ...first, sequence: i, eventId: 'cogseed-event-' + i, type,
      payload: { text: '进度 · 🌱'.repeat(20) } }));
  }
  fs.writeFileSync(file, lines.join('\n') + '\n');
  await store.updateCogSeedTask(user, task.taskId, current => ({ ...current, status: 'completed' }));
  return { store, task, file, paths };
}

describe('long task event replay', () => {
  it('resolves an admission receipt past all ordinary replay pages and validates the rest of the log', async () => {
    const { task, file, store } = await seed(5001);
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const receipt = await events.findCogSeedTaskEvent(user, task.taskId, event => event.type === 'task.completed');
    expect(receipt?.sequence).toBe(5001);
    expect(await store.ensureCogSeedTaskLifecycleArtifact(user, task.taskId)).toBe(false);
    fs.appendFileSync(file, '{bad}\n');
    await expect(events.findCogSeedTaskEvent(user, task.taskId, event => event.sequence === 1)).rejects.toThrow(/malformed/);
  });

  it('stops a first-match predicate but still validates every suffix, including read-only tails', async () => {
    const { task, file } = await seed(6);
    const { findCogSeedTaskEvent } = await import('../../../../src/main/features/cogseed_backend/event-store');
    const matches = vi.fn((row: { type: string }) => row.type === 'tool.started');
    const find = (latest: boolean) => findCogSeedTaskEvent(user, task.taskId, matches, { latest, readOnly: true });
    expect((await find(false))?.sequence).toBe(2);
    expect(matches).toHaveBeenCalledTimes(2);
    matches.mockClear();
    expect((await find(true))?.sequence).toBe(4);
    expect(matches).toHaveBeenCalledTimes(6);
    matches.mockClear();
    fs.appendFileSync(file, '{"partial":');
    const damaged = fs.readFileSync(file);
    await expect(find(false)).rejects.toThrow('incomplete CogSeed event receipt');
    expect(matches).toHaveBeenCalledTimes(2);
    expect(fs.readFileSync(file)).toEqual(damaged);
  });

  it('detects a same-size prefix edit, an invalid suffix and a replaced file between progress appends', async () => {
    const { task, file } = await seed(501);
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const append = () => events.appendCogSeedTaskEvent(user, task.taskId, task.sessionId, 'model.delta', { text: 'x' });
    expect((await append()).sequence).toBe(502);
    expect((await append()).sequence).toBe(503);
    const snapshot = fs.readFileSync(file, 'utf8');
    const invalid = snapshot.replace('"sequence":2,', '"sequence":9,');
    expect(invalid).not.toBe(snapshot);
    fs.writeFileSync(file, invalid);
    await expect(append()).rejects.toThrow(/sequence/);
    expect(fs.readFileSync(file, 'utf8')).toBe(invalid);
    fs.writeFileSync(file, snapshot + '{"invalid":true}');
    await expect(append()).rejects.toThrow(/malformed/);
    expect(fs.readFileSync(file, 'utf8')).toBe(snapshot + '{"invalid":true}');
    fs.writeFileSync(file, snapshot.split('\n').slice(0, 300).join('\n') + '\n');
    expect((await append()).sequence).toBe(301);
    expect((await events.countCogSeedTaskEvents(user, task.taskId)).eventCount).toBe(301);
  });

  it('records every event across pages and writes only one Recall history on simultaneous close', async () => {
    const { task } = await seed(1202);
    const bridge = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
    const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
    const results = await Promise.all(Array.from({ length: 4 }, () => bridge.recordCogSeedTaskRunForRecall(user, task.taskId)));
    const { executionId } = results[0];
    expect(results.every(row => row.executionId === executionId && row.status === 'completed')).toBe(true);
    const facts = { eventCount: 1202, toolStartedCount: 600, toolFinishedCount: 600, modelDeltaCount: 0 };
    expect(await records.read(user, executionId)).toMatchObject(facts);
    const history = await records.readEvents(user, executionId);
    expect(history.map(row => row.type)).toEqual(['queued', 'started', 'cogseed.task', 'terminal']);
    expect(history[2].payload).toMatchObject(facts);
    expect(JSON.stringify(history)).not.toContain('进度');
  });

  it.each(['after create', 'after event write', 'during complete', 'after complete'] as const)(
    'resumes the durable Recall prefix exactly once after a crash %s', async point => {
      const { task, file } = await seed(12);
      const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
      const { recordCogSeedTaskRunForRecall } = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
      const run = () => recordCogSeedTaskRunForRecall(user, task.taskId);
      const { create, appendEvent, complete } = records;
      const crash = new Error('simulated interruption');
      const creation = vi.spyOn(records, 'create');
      if (point === 'after create') {
        creation.mockImplementationOnce(async (...args) => { await create(...args); throw crash; });
      } else if (point === 'after event write') {
        vi.spyOn(records, 'appendEvent').mockImplementationOnce(async (...args) => { await appendEvent(...args); throw crash; });
      } else if (point === 'during complete') {
        const storage = await import('../../../../src/main/storage');
        const write = storage.writeJson;
        let interrupted = false;
        vi.spyOn(storage, 'writeJson').mockImplementation(async (target, data, guard) => {
          if (!interrupted && path.basename(target) === 'record.json' && (data as { status: string }).status === 'completed') {
            interrupted = true;
            throw crash;
          }
          return write(target, data, guard);
        });
      } else {
        vi.spyOn(records, 'complete').mockImplementationOnce(async (...args) => {
          await complete(...args);
          throw crash;
        });
      }
      await expect(run()).rejects.toThrow(crash);
      const { executionId } = creation.mock.calls[0][1];
      const before = await records.readEvents(user, executionId);
      expect(before).toHaveLength(point === 'after create' ? 0 : point === 'after event write' ? 1 : 4);
      expect((await records.read(user, executionId)).status).toBe(point === 'after complete' ? 'completed' : 'queued');
      const first = JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]);
      fs.appendFileSync(file, JSON.stringify({ ...first, sequence: 13, eventId: 'cogseed-event-late', type: 'model.delta' }) + '\n');
      const [one, two] = await Promise.all([run(), run()]);
      expect(one).toEqual(two);
      expect(creation).toHaveBeenCalledTimes(1);
      expect(await records.read(user, executionId)).toMatchObject({ status: 'completed', eventCount: 12, modelDeltaCount: 0 });
      const history = await records.readEvents(user, executionId);
      expect(history.slice(0, before.length)).toEqual(before);
      expect(history.map(row => row.type)).toEqual(['queued', 'started', 'cogseed.task', 'terminal']);
      expect(history[2].payload).toMatchObject({ eventCount: 12, modelDeltaCount: 0 });
    },
  );

  it.each(['started', 'cogseed.task', 'legacy fact'] as const)(
    'keeps the first attempt across a task retry and a second interruption after %s', async point => {
      const store = await import('../../../../src/main/features/cogseed_backend/task-store');
      const paths = await import('../../../../src/main/features/cogseed_backend/paths');
      const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
      const { transitionCogSeedTask } = await import('../../../../src/main/features/cogseed_backend/lifecycle');
      const { recordCogSeedTaskRunForRecall } = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
      const { task } = await store.createCogSeedTask(user, { task: 'Retry', requestId: 'req-first' });
      for (const state of ['queued', 'running', 'failed'] as const) await transitionCogSeedTask(user, task.taskId, state);
      const { appendEvent } = records;
      const stopAt = point === 'started' ? 'started' : 'cogseed.task';
      const writer = vi.spyOn(records, 'appendEvent').mockImplementation(async (...args) => {
        const row = await appendEvent(...args);
        if (row.type === stopAt || row.type === 'terminal') throw new Error('interrupted ' + row.type);
        return row;
      });
      const run = () => recordCogSeedTaskRunForRecall(user, task.taskId);
      await expect(run()).rejects.toThrow('interrupted ' + stopAt);
      const id = writer.mock.calls[0][1];
      const prefix = await records.readEvents(user, id);
      expect(prefix).toHaveLength(point === 'started' ? 2 : 3);
      const snapshot = await records.read(user, id);
      expect(snapshot).toMatchObject({
        status: 'queued', eventCount: 4, recallSnapshot: { status: 'failed', requestId: 'req-first' },
      });
      if (point === 'legacy fact') {
        delete snapshot.recallSnapshot;
        fs.writeFileSync(paths.cogseedExecutionRecordFile(user, id), JSON.stringify(snapshot));
      }
      for (const state of ['queued', 'running', 'completed'] as const) await transitionCogSeedTask(user, task.taskId, state);
      await store.updateCogSeedTask(user, task.taskId, current => ({ ...current, requestId: 'req-retry' }));
      await expect(run()).rejects.toThrow('interrupted terminal');
      expect((await records.read(user, id)).status).toBe('queued');
      await expect(run()).resolves.toMatchObject({ status: 'failed' });
      expect(await records.read(user, id)).toMatchObject({ status: 'failed', eventCount: 4 });
      const history = await records.readEvents(user, id);
      expect(history).toHaveLength(4);
      expect(history.slice(0, prefix.length)).toEqual(prefix);
      expect(history[2].payload).toMatchObject({ status: 'failed', requestId: 'req-first', eventCount: 4 });
      expect(history[3].payload).toEqual({ status: 'failed' });
    },
  );

  it('refuses a conflicting Recall prefix without extending or completing it', async () => {
    const { task } = await seed(3);
    const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
    const { recordCogSeedTaskRunForRecall } = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
    const { appendEvent } = records;
    const write = vi.spyOn(records, 'appendEvent').mockImplementationOnce(async (uid, id) => {
      await appendEvent(uid, id, 'queued', { sessionId: 'other' });
      throw new Error('interruption');
    });
    await expect(recordCogSeedTaskRunForRecall(user, task.taskId)).rejects.toThrow('interruption');
    await expect(recordCogSeedTaskRunForRecall(user, task.taskId)).rejects.toThrow(/history conflict/);
    const id = write.mock.calls[0][1];
    expect(await records.readEvents(user, id)).toHaveLength(1);
    expect((await records.read(user, id)).status).toBe('queued');
  });

  it.each(['torn UTF-8', 'missing separator'])('recovers a Recall write with a %s without losing its prefix', async damage => {
    const { task, paths } = await seed(3);
    const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
    const { recordCogSeedTaskRunForRecall } = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
    const run = () => recordCogSeedTaskRunForRecall(user, task.taskId);
    const { appendEvent } = records;
    const write = vi.spyOn(records, 'appendEvent').mockImplementationOnce(async (...args) => {
      await appendEvent(...args);
      throw new Error('stopped after first event');
    });
    await expect(run()).rejects.toThrow('stopped after first event');
    const id = write.mock.calls[0][1];
    const file = paths.cogseedExecutionEventsFile(user, id);
    const prefix = fs.readFileSync(file);
    if (damage === 'torn UTF-8') {
      fs.appendFileSync(file, Buffer.from('{"schemaVersion":1,"payload":"🌱').subarray(0, -1));
    } else {
      fs.truncateSync(file, prefix.length - 1);
    }
    await Promise.all([run(), run()]);
    expect(fs.readFileSync(file).subarray(0, prefix.length)).toEqual(prefix);
    const rows = await records.readEvents(user, id);
    expect(rows.map(row => row.sequence)).toEqual([1, 2, 3, 4]);
    expect(rows.map(row => row.type)).toEqual(['queued', 'started', 'cogseed.task', 'terminal']);
    expect((await records.read(user, id)).status).toBe('completed');
  });

  it('never discards invalid execution rows or repairs past an invalid prefix', async () => {
    const { task, paths } = await seed(3);
    const records = await import('../../../../src/main/features/cogseed_backend/cogseed-execution-store');
    const { recordCogSeedTaskRunForRecall } = await import('../../../../src/main/features/cogseed_backend/recall-bridge');
    const { executionId } = await recordCogSeedTaskRunForRecall(user, task.taskId);
    const file = paths.cogseedExecutionEventsFile(user, executionId);
    const prefix = fs.readFileSync(file, 'utf8');
    for (const damaged of [prefix + '{"unfinished":\n', prefix + '{bad}', prefix + '{"unknown":true}',
      prefix.replace('"sequence":2', '"sequence":7') + '{"unfinished":']) {
      fs.writeFileSync(file, damaged);
      await expect(records.readEvents(user, executionId)).rejects.toThrow(/malformed/);
      await expect(records.appendEvent(user, executionId, 'queued', {})).rejects.toThrow(/malformed/);
      expect(fs.readFileSync(file, 'utf8')).toBe(damaged);
    }
  });

  it('does not erase complete but invalid final records or repair a tail after an invalid sequence', async () => {
    const { task, file } = await seed(3);
    const events = await import('../../../../src/main/features/cogseed_backend/event-store');
    const original = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, original + '{"unrecognized":true}');
    await expect(events.readCogSeedTaskEvents(user, task.taskId)).rejects.toThrow(/malformed/);
    expect(fs.readFileSync(file, 'utf8')).toBe(original + '{"unrecognized":true}');
    const torn = original.replace('"sequence":2', '"sequence":9') + '{"torn":';
    fs.writeFileSync(file, torn);
    await expect(events.readCogSeedTaskEvents(user, task.taskId)).rejects.toThrow(/malformed/);
    expect(fs.readFileSync(file, 'utf8')).toBe(torn);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

let tmpRoot: string;
let prevWorkspaceRoot: string | undefined;
const uid = 'u-host-escalate';

beforeEach(() => {
  vi.resetModules();
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-host-escalate-'));
  prevWorkspaceRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpRoot;
});

afterEach(() => {
  if (prevWorkspaceRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = prevWorkspaceRoot;
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('host-tool-escalation — beforeTool real-task auto-escalation', () => {
  it('does not escalate non-task read tools', async () => {
    const { createHostToolAutoEscalator } = await import('../../../../src/main/features/kstar/host-tool-escalation');
    const { readKstarTaskLifecycle } = await import('../../../../src/main/features/kstar/lifecycle-adapter');
    const onEscalated = vi.fn();
    const escalator = createHostToolAutoEscalator({
      userId: uid,
      conversationId: 'cid-read-only',
      taskText: '你好，随便聊聊',
      onEscalated,
    });

    const res = await escalator.onBeforeTool('read_file');
    expect(res).toEqual({ escalated: false, reason: 'not_task_tool', toolName: 'read_file' });
    expect(onEscalated).not.toHaveBeenCalled();
    const lifecycle = await readKstarTaskLifecycle(uid, 'cid-read-only');
    expect(lifecycle.task).toBeUndefined();
    expect(lifecycle.requirement).toBeUndefined();
  });

  it('auto-escalates substantive tools once and records host_tool_auto_escalate routing decision', async () => {
    const { createHostToolAutoEscalator } = await import('../../../../src/main/features/kstar/host-tool-escalation');
    const { readKstarTaskLifecycle } = await import('../../../../src/main/features/kstar/lifecycle-adapter');
    const { readConversationTaskState } = await import('../../../../src/main/features/kstar/requirement-store');

    const cid = 'cid-auto-escalate';

    const onEscalated = vi.fn();
    const escalator = createHostToolAutoEscalator({
      userId: uid,
      conversationId: cid,
      taskText: '帮我把周报脚本写出来并用 PPT 总结',
      onEscalated,
    });

    // Simulate parallel substantive tool calls in the same turn
    const [r1, r2] = await Promise.all([
      escalator.onBeforeTool('write_file'),
      escalator.onBeforeTool('create_pptx'),
    ]);
    expect(r1.escalated).toBe(true);
    expect(r1.reason).toBe('escalated');
    expect(r2).toEqual(r1);
    expect(onEscalated).toHaveBeenCalledTimes(1);

    const r3 = await escalator.onBeforeTool('bash');
    expect(r3).toEqual({ escalated: false, reason: 'already_open', toolName: 'bash' });

    const lifecycle = await readKstarTaskLifecycle(uid, cid);
    expect(lifecycle.task?.id).toBe(r1.taskId);
    expect(lifecycle.requirement?.id).toBe(r1.requirementId);
    expect(lifecycle.requirement?.status).toBe('open');
    expect(lifecycle.projection?.status).toBe('confirmed');

    const state = await readConversationTaskState(uid, cid);
    expect(state?.routingDecisions?.some((d) => d.kind === 'host_tool_auto_escalate')).toBe(true);
  });

  it('skips escalation when an open task already exists or markTaskOpen was called', async () => {
    const { createHostToolAutoEscalator } = await import('../../../../src/main/features/kstar/host-tool-escalation');
    const escalator = createHostToolAutoEscalator({
      userId: uid,
      conversationId: 'cid-already-open',
      taskText: '做个分析',
      initialTaskOpen: false,
    });
    escalator.markTaskOpen();

    const res = await escalator.onBeforeTool('run_skill');
    expect(res).toEqual({ escalated: false, reason: 'already_open', toolName: 'run_skill' });
  });
});

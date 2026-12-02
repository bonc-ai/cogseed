import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { authorizeRuntimeResultRecord } from '../../../../../src/main/features/cogseed_backend/result-source-authorization';
import { extractReadableReferencedFiles } from '../../../../../src/main/features/cogseed_backend/p3394-wake-dispatcher';
import type { NativeRuntimeTurnRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

let tmpDir: string;
let previousRoot: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-handoff-auth-'));
  previousRoot = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
});

afterEach(() => {
  if (previousRoot === undefined) delete process.env.COGSEED_WORKSPACE_ROOT;
  else process.env.COGSEED_WORKSPACE_ROOT = previousRoot;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function makeRequest(allowedDir: string): RuntimeKernelRequest {
  return {
    userId: 'user-auth',
    requestId: 'req-wake-1',
    runtimeSessionId: 'mruntime-wake-1',
    task: 'read transcript',
    context: [],
    attachments: [],
    readOnlyRoots: [allowedDir],
    writableRoots: [allowedDir],
    workspaceRoot: allowedDir,
    workingDir: allowedDir,
    toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'workspace' },
    capabilities: [],
    allowedSkillIds: [],
    skillVersionPins: [],
  };
}

describe('handoff read_file refusal receipt and referenced file extraction (2026-11-30 repro)', () => {
  it('allows replaying a refused read_file error receipt in history without leaking file bytes', async () => {
    const allowedDir = path.join(tmpDir, 'workspace');
    const outsideFile = path.join(tmpDir, 'outside.md');
    fs.mkdirSync(allowedDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'secret', 'utf8');

    const req = makeRequest(allowedDir);
    const refusedRow: NativeRuntimeTurnRecord = {
      type: 'turn',
      request_id: req.requestId,
      role: 'tool',
      content: 'path outside allowed roots',
      tool: {
        callId: 'call-1',
        name: 'read_file',
        input: { path: outsideFile },
        result: { content: 'path outside allowed roots', isError: true },
      },
      created_at: '2026-11-30T00:00:00Z',
    };

    // History replay of a refusal without persisted output is allowed so the model can explain.
    expect(await authorizeRuntimeResultRecord(req.userId, req, refusedRow, [refusedRow], undefined, true)).not.toBeNull();
    // Non-history Result Store read still denies out-of-root paths.
    expect(await authorizeRuntimeResultRecord(req.userId, req, refusedRow, [refusedRow], undefined, false)).toBeNull();

    // A successful read whose path is no longer allowed is still strictly denied.
    const okRow: NativeRuntimeTurnRecord = {
      ...refusedRow,
      tool: {
        ...refusedRow.tool!,
        result: { content: 'secret', isError: false },
      },
    };
    expect(await authorizeRuntimeResultRecord(req.userId, req, okRow, [okRow], undefined, true)).toBeNull();
  });

  it('extracts existing external file paths referenced in wake task text while skipping URLs and workspace files', () => {
    const workspaceDir = path.join(tmpDir, 'ws');
    const externalDir = path.join(tmpDir, 'external');
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(externalDir, { recursive: true });
    const extFile = path.join(externalDir, '会议A_11月产品评审讨论.md');
    const wsFile = path.join(workspaceDir, 'local.md');
    fs.writeFileSync(extFile, '# test', 'utf8');
    fs.writeFileSync(wsFile, '# ws', 'utf8');

    const text = `原始记录文件：${extFile}。\n参考链接：https://example.com/a/b/c.md\n工作区文件：${wsFile}\n不存在：${path.join(externalDir, 'missing.md')}`;
    const files = extractReadableReferencedFiles('user-auth', text, workspaceDir);
    expect(files).toEqual([path.resolve(extFile)]);
  });
});

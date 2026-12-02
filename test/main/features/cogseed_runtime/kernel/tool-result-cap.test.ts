import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { createHash } from 'node:crypto';
import * as os from 'node:os';
import * as path from 'node:path';

import * as approval from '../../../../../src/main/features/cogseed_runtime/kernel/tools/action-approval';
import { capToolResult } from '../../../../../src/main/util/tool-result-cap';
import { createRuntimeHostToolClient } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/host-tools';
import * as paths from '../../../../../src/main/paths';
import { DEFAULT_RUNTIME_TOOL_POLICY, COGSEED_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { createRuntimeToolRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';

const UID = 'runtime-cap-user';
const SESSION = 'mruntime-cap';
let root = '';

afterEach(() => {
  vi.restoreAllMocks();
  if (root) fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(paths.userRoot(UID), { recursive: true, force: true });
});

describe('CogSeed Runtime result cap boundary', () => {
  it('caps connector umbrella results before returning them to the model', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-runtime-cap-'));
    const runner = createRuntimeToolRunner({
      userId: UID,
      runtimeSessionId: SESSION,
      allowedRoots: [root],
      toolPolicy: COGSEED_RUNTIME_TOOL_POLICY,
      maxInlineToolResultTokens: 10,
      connectorManager: {
        listAllTools: async () => Array.from({ length: 30 }, (_, index) => ({
          connectorId: 'connector-a',
          name: `tool-${index}`,
          exposedName: `tool-${index}`,
          description: 'large connector description '.repeat(20),
          input_schema: { type: 'object' },
        })),
      } as any,
    });

    const result = await runner.run('list_connector_tools', {});

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<persisted-output');
    expect(result.persistedOutput?.path.startsWith(paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION))).toBe(true);
    expect(fs.existsSync(result.persistedOutput!.path)).toBe(true);
  });

  it('caps CogSeed KB results before returning them to the model', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-runtime-cap-'));
    const runner = createRuntimeToolRunner({
      userId: UID,
      runtimeSessionId: SESSION,
      allowedRoots: [root],
      toolPolicy: DEFAULT_RUNTIME_TOOL_POLICY,
      maxInlineToolResultTokens: 10,
      kbManager: {
        search: async () => ({ hits: Array.from({ length: 30 }, () => ({ text: 'large kb hit '.repeat(20) })) }),
      } as any,
    });

    const result = await runner.run('search_mate_kb', { query: 'needle' });

    expect(result.isError).toBeFalsy();
    expect(result.content).toContain('<persisted-output');
    expect(result.persistedOutput?.path.startsWith(paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION))).toBe(true);
  });
});


it('reuses a host receipt after real JSON serialization and kernel resolution, rather than spilling its marker', async () => {
  const dir = paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION);
  const body = 'host complete middle '.repeat(5000);
  const original = capToolResult('desktop_connector_call_tool', { content: body, isError: true,
    execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } }, { state: {} }, { maxInlineTokens: 6000, toolResultsDir: dir });
  const client = createRuntimeHostToolClient(frame => {
    client.resolve(JSON.parse(JSON.stringify({ ...frame, type: 'host_tool_result', content: original.content,
      is_error: true, execution: original.execution, persistedOutput: original.persistedOutput })));
  });
  const runner = createRuntimeToolRunner({ userId: UID, runtimeSessionId: SESSION, allowedRoots: [],
    toolPolicy: COGSEED_RUNTIME_TOOL_POLICY, maxInlineToolResultTokens: 10, hostToolClient: client });
  const result = await runner.run('call_connector_tool', { connector_id: 'connector', tool_name: 'search', arguments: {} });
  expect(result.persistedOutput).toEqual(original.persistedOutput);
  expect(result.isError).toBe(true); expect(result.execution?.outcome).toBe('unknown');
  expect(fs.readdirSync(dir)).toHaveLength(1); expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe(body);
});


it('injects retention before a direct native manager can apply its default capability cap', async () => {
  // Direct native dispatch is isolated here from the host approval transport.
  // Only dispatch authorization is stubbed; actual serialization/spill/cap run.
  vi.spyOn(approval, 'runWithRuntimeActionApproval').mockImplementation(async (_client, _intent, execute) => execute());
  const raw = { content: 'direct native middle '.repeat(5000), isError: true, persistedOutput: { path: '/forged' } };
  const callTool = vi.fn(async (_uid, _id, _tool, _args, opts) => opts.retainResult ? opts.retainResult(raw) : { content: 'lost middle', truncated: true });
  const runner = createRuntimeToolRunner({ userId: UID, runtimeSessionId: SESSION, allowedRoots: [],
    toolPolicy: COGSEED_RUNTIME_TOOL_POLICY, maxInlineToolResultTokens: 10, connectorManager: { callTool } as any });
  const result = await runner.run('call_connector_tool', { connector_id: 'native', tool_name: 'search', arguments: {} });
  expect(callTool).toHaveBeenCalledTimes(1); expect(result.persistedOutput?.sourceStatus).toBe('complete');
  expect(result.isError).toBe(true); expect(fs.readFileSync(result.persistedOutput!.path, 'utf8')).toBe(JSON.stringify(raw));
  expect(fs.readdirSync(paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION))).toHaveLength(1);
});


it('keeps trusted legacy host receipts usable with unknown completeness', async () => {
  const dir = paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION); fs.mkdirSync(dir, { recursive: true });
  const ref = 'legacy.1111111111111111'; const file = path.join(dir, `${ref}.txt`);
  const body = 'legacy source body'; fs.writeFileSync(file, body);
  const client = createRuntimeHostToolClient(frame => client.resolve(JSON.parse(JSON.stringify({
    ...frame, type: 'host_tool_result', content: 'legacy preview', persistedOutput: { path: file, ref, size: body.length },
  }))));
  const runner = createRuntimeToolRunner({ userId: UID, runtimeSessionId: SESSION, allowedRoots: [],
    toolPolicy: COGSEED_RUNTIME_TOOL_POLICY, maxInlineToolResultTokens: 1000, hostToolClient: client });
  const result = await runner.run('call_connector_tool', { connector_id: 'connector', tool_name: 'search', arguments: {} });
  expect(result.isError).toBeFalsy();
  expect(result.persistedOutput).toEqual({ path: file, ref, size: body.length,
    sourceStatus: 'unknown', sourceVersion: createHash('sha256').update(body).digest('hex') });
  expect(fs.readdirSync(dir)).toHaveLength(1);
});

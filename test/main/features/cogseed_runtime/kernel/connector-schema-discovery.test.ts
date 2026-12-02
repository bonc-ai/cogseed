/** E1a exercises the real runner, host, visibility resolver and native manager.
 * Only the desktop registry/agent lookup and transport are controlled fixtures. */
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as paths from '../../../../../src/main/paths';
import type { ConnectorInstance, ToolSchema } from '../../../../../src/main/features/connectors/types';
import { setConnectorEnabled } from '../../../../../src/main/features/component_enabled';
import { createCogSeedConnector, updateCogSeedConnectorEnabledSubtools } from '../../../../../src/main/features/cogseed_backend/connector-store';
import { cogseedConnectorManager, createCogSeedConnectorManager } from '../../../../../src/main/features/cogseed_backend/connector-manager';
import { runDesktopConnectorTool } from '../../../../../src/main/features/cogseed_backend/desktop-connectors';
import { createRuntimeToolRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/runner';
import { getRuntimeOpenAIToolCatalog } from '../../../../../src/main/features/cogseed_runtime/kernel/tools/catalog';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';

const state = vi.hoisted(() => ({ instances: [] as ConnectorInstance[], agentConnectors: [] as string[] }));
vi.mock('../../../../../src/main/features/connectors/manager', () => ({
  listInstances: (uid: string) => uid === 'e1a-schema-user' ? state.instances : [],
}));
vi.mock('../../../../../src/main/features/agents', () => ({
  getAgentForChatDispatch: async () => ({ enabled_connectors: state.agentConnectors }),
}));
vi.mock('../../../../../src/main/features/connectors/availability', () => ({ isConnectorRuntimeEnabled: () => true }));
vi.mock('../../../../../src/main/features/connectors/catalog', () => ({
  findCatalogEntry: (id: string) => ['e1a-desktop', 'e1a-catalog-only'].includes(id) ? { id } : undefined,
}));

const UID = 'e1a-schema-user';
const DESKTOP = 'e1a-desktop';
const NATIVE = 'cogseed-connector-e1a';
const SESSION = 'mruntime-e1a';
const policy = { ...DEFAULT_RUNTIME_TOOL_POLICY, connectors: 'enabled' as const };
const search: ToolSchema = { name: 'search', description: 'SEARCH_SCHEMA_SENTINEL', input_schema: {
  type: 'object', properties: { query: { type: 'string' }, options: { type: 'object', properties: { limit: { type: 'integer' } } } },
  required: ['query'], additionalProperties: false,
} };
const details: ToolSchema = { name: 'details', description: 'DETAILS_SCHEMA_SENTINEL', input_schema: { type: 'object' } };
const hidden: ToolSchema = { name: 'delete', description: 'HIDDEN_SCHEMA_SENTINEL', input_schema: { type: 'object' } };
let schemas: ToolSchema[];
let connection: { isConnected: boolean; connect: ReturnType<typeof vi.fn>; listTools: ReturnType<typeof vi.fn>; callTool: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> };
let manager: ReturnType<typeof createCogSeedConnectorManager>;
const request = (overrides = {}) => ({ user_id: UID, request_id: 'req-e1a', runtime_session_id: SESSION, tool_policy: policy, ...overrides } as any);

beforeEach(async () => {
  schemas = [search, details, hidden];
  state.instances = [{ id: DESKTOP, display_name: 'E1a desktop', transport: { kind: 'streamable-http', url: 'https://example.invalid' },
    enabled_subtools: ['search', 'details'], tools_cache: schemas, tools_cached_at: 0,
    status: { kind: 'connected', since: 0 }, created_at: '', updated_at: '' }];
  state.agentConnectors = [DESKTOP];
  connection = { isConnected: false,
    connect: vi.fn(async () => { connection.isConnected = true; }),
    listTools: vi.fn(async () => schemas), callTool: vi.fn(), close: vi.fn(async () => { connection.isConnected = false; }) };
  manager = createCogSeedConnectorManager({ connectionFactory: () => connection });
  await createCogSeedConnector(UID, { id: NATIVE, displayName: 'E1a native',
    transport: { kind: 'streamable-http', url: 'https://example.invalid' }, enabledSubtools: ['search', 'details'] });
  vi.spyOn(cogseedConnectorManager, 'listTools').mockImplementation(manager.listTools);
  vi.spyOn(cogseedConnectorManager, 'listAllTools').mockImplementation(manager.listAllTools);
});
afterEach(async () => {
  await manager.closeAll(UID);
  vi.restoreAllMocks();
  fs.rmSync(paths.userRoot(UID), { recursive: true, force: true });
});

type Route = 'desktop-host' | 'native-host' | 'native-direct';
function setupRoute(route: Route, overrides = {}) {
  const hostCall = vi.fn(async (call: any) => runDesktopConnectorTool(UID, call.name, call.input, request(overrides), call.signal));
  const runner = createRuntimeToolRunner({ userId: UID, runtimeSessionId: SESSION, requestId: 'req-e1a', allowedRoots: [],
    toolPolicy: policy, maxInlineToolResultTokens: 1000, connectorManager: manager,
    ...(route !== 'native-direct' ? { hostToolClient: { call: hostCall } as any } : {}) });
  const id = route === 'desktop-host' ? DESKTOP : NATIVE;
  return { runner, id, hostCall, list: (input: Record<string, unknown>) => runner.run('list_connector_tools', input) };
}
function expectAtomicError(result: { content: string; isError?: boolean; persistedOutput?: unknown }, code = 'E_RUNTIME_CONNECTOR_SCOPE') {
  expect(result.isError).toBe(true);
  expect(result.content).toContain(code);
  expect(result.content).not.toMatch(/SCHEMA_SENTINEL|input_schema|persisted-output/);
  expect(result.persistedOutput).toBeUndefined();
}

describe.each<Route>(['desktop-host', 'native-host', 'native-direct'])('selective discovery through %s', route => {
  it('keeps legacy discovery with and without connector_id', async () => {
    const { list, id } = setupRoute(route);
    const legacy = await list({ connector_id: id });
    expect(legacy.isError).toBeFalsy();
    expect(JSON.parse(legacy.content)).toEqual(['search', 'details'].map(name => expect.objectContaining({ connector_id: id, tool_name: name })));
    const all = JSON.parse((await list({})).content);
    expect(all.map((tool: any) => tool.tool_name)).toEqual(route === 'native-direct' ? ['search', 'details'] : ['search', 'details', 'search', 'details']);
    expect(all.some((tool: any) => tool.tool_name === 'delete')).toBe(false);
  });

  it('trims connector/name inputs, deduplicates exact names and preserves full schema shape', async () => {
    const { list, id, hostCall } = setupRoute(route);
    const result = await list({ connector_id: ` ${id} `, tool_names: [' search ', 'search'] });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content)).toEqual([{ connector_id: id, tool_name: search.name,
      description: search.description, input_schema: search.input_schema,
      ...(route === 'native-direct' ? { exposed_name: `cogseed_connector__${id}__search` } : {}) }]);
    if (route !== 'native-direct') expect(hostCall.mock.calls[0][0]).toMatchObject({ name: 'desktop_connector_list_tools' });
  });

  it.each([
    { connector_id: undefined, tool_names: ['search'] }, { connector_id: '', tool_names: ['search'] },
    { connector_id: '  ', tool_names: ['search'] }, { connector_id: 7, tool_names: ['search'] },
    { tool_names: [] }, { tool_names: null }, { tool_names: 'search' },
    { tool_names: [''] }, { tool_names: ['search', '  '] }, { tool_names: ['search', 3] }, { tool_names: [{}] },
  ])('rejects invalid selective input before discovery: %j', async invalid => {
    const { list, id } = setupRoute(route);
    expectAtomicError(await list({ connector_id: id, ...invalid }), 'E_RUNTIME_CONNECTOR_INPUT');
    expect(connection.listTools).not.toHaveBeenCalled();
  });

  it.each(['delete', 'unknown', 'Search', `cogseed_connector__${NATIVE}__search`])('rejects an entire mixed selection containing %s', async unavailable => {
    const { list, id } = setupRoute(route);
    expectAtomicError(await list({ connector_id: id, tool_names: ['search', unavailable] }));
  });

  it('rechecks enabled subtools after a successful discovery', async () => {
    const { list, id } = setupRoute(route);
    expect((await list({ connector_id: id, tool_names: ['search'] })).isError).toBeFalsy();
    if (route === 'desktop-host') state.instances[0].enabled_subtools = ['details'];
    else await updateCogSeedConnectorEnabledSubtools(UID, id, ['details']);
    expectAtomicError(await list({ connector_id: id, tool_names: ['search', 'details'] }));
  });

  it('does not reuse a previously learned schema after disconnect', async () => {
    const { list, id } = setupRoute(route);
    expect((await list({ connector_id: id, tool_names: ['search'] })).isError).toBeFalsy();
    if (route === 'desktop-host') state.instances[0].status = { kind: 'disconnected' };
    else { connection.isConnected = false; connection.connect.mockRejectedValue(new Error('fixture disconnected')); }
    expectAtomicError(await list({ connector_id: id, tool_names: ['search'] }));
  });

  it('uses current live schemas rather than a cached discovery response', async () => {
    const { list, id } = setupRoute(route);
    expect((await list({ connector_id: id, tool_names: ['search'] })).isError).toBeFalsy();
    schemas = [details];
    state.instances[0].tools_cache = schemas;
    expectAtomicError(await list({ connector_id: id, tool_names: ['search', 'details'] }));
  });

  it('excludes a large unselected schema before the inline cap and spill', async () => {
    schemas = [{ ...details, description: 'UNSELECTED_SCHEMA_SENTINEL'.repeat(20000) }, search, hidden];
    state.instances[0].tools_cache = schemas;
    const { list, id } = setupRoute(route);
    const result = await list({ connector_id: id, tool_names: ['search'] });
    expect(result.isError).toBeFalsy();
    expect(JSON.parse(result.content)).toEqual([expect.objectContaining({ tool_name: 'search', input_schema: search.input_schema })]);
    expect(result.content).not.toContain('UNSELECTED_SCHEMA_SENTINEL');
    expect(result.persistedOutput).toBeUndefined();
    expect(fs.existsSync(paths.cogseedRuntimeSessionToolResultsDir(UID, SESSION))).toBe(false);
  });
});

describe('desktop host discovery boundaries', () => {
  it('validates host requests independently of the runner', async () => {
    expectAtomicError(await runDesktopConnectorTool(UID, 'desktop_connector_list_tools', { tool_names: ['search'] }, request()), 'E_RUNTIME_CONNECTOR_INPUT');
    expectAtomicError(await runDesktopConnectorTool(UID, 'desktop_connector_list_tools', { connector_id: DESKTOP, tool_names: [] }, request()), 'E_RUNTIME_CONNECTOR_INPUT');
  });
  it('retains actor scope and prevents worker access to the parallel native store', async () => {
    const { list } = setupRoute('desktop-host', { agent_id: 'worker-e1a' });
    expect((await list({ connector_id: DESKTOP, tool_names: ['search'] })).isError).toBeFalsy();
    state.agentConnectors = [];
    expectAtomicError(await list({ connector_id: DESKTOP, tool_names: ['search'] }));
    expectAtomicError(await list({ connector_id: NATIVE, tool_names: ['search'] }));
    expect(cogseedConnectorManager.listTools).not.toHaveBeenCalled();
    expect(cogseedConnectorManager.listAllTools).not.toHaveBeenCalled();
  });
  it('rechecks the user enable toggle and never falls through a desktop catalog id to native discovery', async () => {
    const { list } = setupRoute('desktop-host');
    expect((await list({ connector_id: DESKTOP, tool_names: ['search'] })).isError).toBeFalsy();
    setConnectorEnabled(UID, DESKTOP, false);
    expectAtomicError(await list({ connector_id: DESKTOP, tool_names: ['search'] }));
    expectAtomicError(await list({ connector_id: 'e1a-catalog-only', tool_names: ['search'] }));
    expect(cogseedConnectorManager.listTools).not.toHaveBeenCalled();
  });
  it('preserves host user and connector policy guards', async () => {
    for (const overrides of [{ user_id: 'other-user' }, { tool_policy: { ...policy, connectors: 'none' } }]) {
      const { list } = setupRoute('desktop-host', overrides);
      expectAtomicError(await list({ connector_id: DESKTOP, tool_names: ['search'] }), 'E_RUNTIME_CONNECTOR_DISABLED');
    }
    expect(connection.listTools).not.toHaveBeenCalled();
  });
  it('preserves direct manager user isolation', async () => {
    const runner = createRuntimeToolRunner({ userId: 'e1a-other-user', runtimeSessionId: SESSION, allowedRoots: [], toolPolicy: policy, connectorManager: manager });
    expectAtomicError(await runner.run('list_connector_tools', { connector_id: NATIVE, tool_names: ['search'] }));
    expect(connection.listTools).not.toHaveBeenCalled();
  });
});

it('publishes optional selective discovery in the SDK catalog and encourages learned schema reuse', () => {
  const tool = getRuntimeOpenAIToolCatalog().find(tool => tool.name === 'list_connector_tools')!;
  expect(tool.parameters).toMatchObject({ type: 'object', additionalProperties: false, properties: {
    connector_id: { type: 'string' }, tool_names: { type: 'array', minItems: 1, items: { type: 'string', minLength: 1 } },
  } });
  expect(tool.parameters.required ?? []).not.toContain('connector_id');
  expect(tool.parameters.required ?? []).not.toContain('tool_names');
  expect(tool.description).toMatch(/reuse.*schemas/i);
  expect(tool.description).toMatch(/tool_names/);
  expect(tool.description).toMatch(/connector_id/);
});

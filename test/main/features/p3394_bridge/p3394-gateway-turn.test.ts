/**
 * P3394 gateway turn runner — group-chat dispatch path (自愈/重试/错误分类).
 *
 * The runner is the conversation-side entry for 「外接」agents
 * (runtime.kind === 'p3394-gateway'): it resolves the node, auto-starts the
 * managed gateway when the node is offline, retries only explicit pre-send
 * failures with the same exact envelope, and maps failures to explicit failure codes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { outboxRecordSubmitted, outboxFindHostExecution, outboxFilePath } from '../../../../src/main/features/p3394_bridge/outbound-outbox';

// vi.mock factories are hoisted above the imports, so the fns must live in
// vi.hoisted to avoid TDZ ("Cannot access 'x' before initialization").
const mocks = vi.hoisted(() => ({
  detectOne: vi.fn(),
  bindSessionCid: vi.fn(),
  getP3394BridgeHandle: vi.fn(),
  getP3394OutboundHub: vi.fn(),
  listP3394Peers: vi.fn(),
  buildP3394OutboundEnvelope: vi.fn(),
  captureWorkspaceScope: vi.fn(),
  p3394ExternalGatewayIdFor: vi.fn(),
  startExternalGateway: vi.fn(),
  listExternalGateways: vi.fn(),
}));

vi.mock('../../../../src/main/features/local_agents/registry.js', () => ({ detectOne: mocks.detectOne }));
vi.mock('../../../../src/main/features/p3394_bridge/app-wiring', () => ({
  getP3394OutboundHub: mocks.getP3394OutboundHub,
  getP3394BridgeHandle: mocks.getP3394BridgeHandle,
  listP3394Peers: mocks.listP3394Peers,
}));
vi.mock('../../../../src/main/features/cogseed_backend/p3394-host-adapter', () => ({ buildP3394OutboundEnvelope: mocks.buildP3394OutboundEnvelope }));
vi.mock('../../../../src/main/features/p3394_bridge/workspace-scope', () => ({ captureP3394WorkspaceScope: mocks.captureWorkspaceScope }));
vi.mock('../../../../src/main/features/p3394_bridge/external-gateways', () => ({
  p3394ExternalGatewayIdFor: mocks.p3394ExternalGatewayIdFor,
  startExternalGateway: mocks.startExternalGateway,
  listExternalGateways: mocks.listExternalGateways,
}));

import { runP3394GatewayTurn } from '../../../../src/main/features/p3394_bridge/p3394-gateway-turn';

const baseInput = {
  uid: 'user-1',
  cid: 'cid-1',
  agent: { agent_id: 'agent-ext-1', name: 'Hermes' },
  cli: 'hermes',
  prompt: 'review this',
};

let workspaceReserved = false;
const hub = {
  findHostExecution: vi.fn(),
  sendAndWait: vi.fn(async () => ({ text: 'hermes reply' })),
  waitForSessionFree: vi.fn(async () => true),
  isPeerBusy: vi.fn(() => false),
  tryReservePeerWorkspaceChange: vi.fn(),
};

describe('P3394 gateway turn runner', () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  beforeEach(() => {
    mocks.bindSessionCid.mockReset().mockResolvedValue(undefined);
    mocks.getP3394BridgeHandle.mockReset().mockReturnValue({ ownerUserId: 'user-1', assertCurrentAccount: () => {}, bindSessionCid: mocks.bindSessionCid });
    mocks.detectOne.mockReset();
    mocks.getP3394OutboundHub.mockReset();
    mocks.listP3394Peers.mockReset();
    mocks.buildP3394OutboundEnvelope.mockReset();
    mocks.captureWorkspaceScope.mockReset().mockResolvedValue(undefined);
    mocks.p3394ExternalGatewayIdFor.mockReset();
    mocks.startExternalGateway.mockReset();
    mocks.listExternalGateways.mockReset().mockReturnValue([]);
    hub.isPeerBusy.mockReset().mockReturnValue(false);
    workspaceReserved = false;
    hub.tryReservePeerWorkspaceChange.mockReset().mockImplementation(() => {
      if (workspaceReserved || hub.isPeerBusy()) return null;
      workspaceReserved = true;
      let held = true;
      const release = () => {
        if (!held) return;
        held = false;
        workspaceReserved = false;
      };
      return { release, sendAndWait: (...args: Parameters<typeof hub.sendAndWait>) => {
        if (!held) throw new Error('p3394_gateway_workspace_busy');
        release();
        return hub.sendAndWait(...args);
      } };
    });
    hub.findHostExecution.mockReset();
    hub.sendAndWait.mockReset();
    hub.waitForSessionFree.mockReset();
    mocks.detectOne.mockResolvedValue({ type: 'hermes', path: '/usr/local/bin/hermes', version: '1.0.0', available: true });
    mocks.getP3394OutboundHub.mockReturnValue(hub);
    mocks.listP3394Peers.mockResolvedValue([]);
    mocks.buildP3394OutboundEnvelope.mockReturnValue({
      spec_version: 'p3394/1.0', message_id: 'msg-1', session_id: 'ses-1', task_id: 'tsk-1',
      kind: 'task', performative: 'request', sender: { agent_id: 'cogseed' }, recipients: [{ agent_id: 'hermes' }],
      payload: { parts: [{ type: 'text', text: 'hi' }] }, idempotency_key: 'idem-1',
    });
    mocks.p3394ExternalGatewayIdFor.mockImplementation((cli: string) => (cli === 'hermes' || cli === 'claude' || cli === 'codex' ? cli : null));
    mocks.startExternalGateway.mockImplementation(async input => ({ ok: true, value: { cli: 'hermes', agent_id: 'hermes', alias: 'Hermes', bin: '/bin/echo', port: 9100, pid: 42, started_at: new Date().toISOString(), running: true, ...(input.workspaceRoot ? { workspace_root: input.workspaceRoot } : {}) } }));
    hub.sendAndWait.mockResolvedValue({ text: 'hermes reply' });
    hub.waitForSessionFree.mockResolvedValue(true);
  });

  it('awaits durable session binding before any outbound send', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    let release!: () => void, entered!: () => void;
    const binding = new Promise<void>(r => { release = r; });
    const started = new Promise<void>(r => { entered = r; });
    mocks.bindSessionCid.mockImplementation(() => { entered(); return binding; });
    const turn = runP3394GatewayTurn(baseInput);
    await started;
    try { expect(hub.sendAndWait).not.toHaveBeenCalled(); }
    finally { release(); await turn; }
    expect(mocks.bindSessionCid).toHaveBeenCalledWith('ses-1', 'cid-1');
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
  });

  it.each(['sync', 'async'])('parks a %s binding failure before send without self-heal', async mode => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    mocks.bindSessionCid.mockImplementation(() => {
      if (mode === 'sync') throw new Error('private binding failure');
      const rejected = Promise.reject(new Error('private binding failure'));
      void rejected.catch(() => {}); return rejected;
    });
    const result = await runP3394GatewayTurn(baseInput);
    expect(result).toMatchObject({ text: '', failureCode: 'p3394_session_binding_failed', failureKind: 'config', deliveryPhase: 'pre_send' });
    expect(hub.sendAndWait).not.toHaveBeenCalled();
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('does not send after abort while durable binding is pending', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    let release!: () => void, entered!: () => void;
    const binding = new Promise<void>(r => { release = r; });
    const started = new Promise<void>(r => { entered = r; });
    mocks.bindSessionCid.mockImplementation(() => { entered(); return binding; });
    const controller = new AbortController();
    const turn = runP3394GatewayTurn({ ...baseInput, signal: controller.signal });
    await started; controller.abort(); release();
    expect(await turn).toMatchObject({ aborted: true, deliveryPhase: 'pre_send' });
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it.each(['handle', 'capability', 'void'])('refuses a foreground conversation send without durable %s proof', async missing => {
    vi.stubEnv('COGSEED_P3394_CONVERSATION', '1');
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    if (missing === 'handle') mocks.getP3394BridgeHandle.mockReturnValue(null);
    if (missing === 'capability') mocks.getP3394BridgeHandle.mockReturnValue({ ownerUserId: 'user-1', assertCurrentAccount: () => {} });
    if (missing === 'void') mocks.bindSessionCid.mockReturnValue(undefined);
    const result = await runP3394GatewayTurn(baseInput);
    expect(result).toMatchObject({ text: '', failureKind: 'config', deliveryPhase: 'pre_send' });
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });
  it('refuses a non-conversation foreground route without an actual host execution binding', async () => {
    vi.stubEnv('COGSEED_P3394_CONVERSATION', '0');
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    mocks.getP3394BridgeHandle.mockReturnValue({ ownerUserId: 'user-1', assertCurrentAccount: () => {} });
    const result = await runP3394GatewayTurn(baseInput);
    expect(result).toMatchObject({ failureKind: 'config', deliveryPhase: 'pre_send' });
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it.each(['valid', 'missing', 'wrong-cid', 'unreadable'])('requires the actual pre-wire outbox original cid in host mode: %s', async proof => {
    const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'bot09-origin-'));
    vi.stubEnv('COGSEED_VARIANT_BASE_DIR', scratch); vi.stubEnv('COGSEED_P3394_CONVERSATION', '0');
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    mocks.getP3394BridgeHandle.mockReturnValue({ ownerUserId: 'user-1', assertCurrentAccount: () => {} });
    hub.findHostExecution.mockImplementation(binding => outboxFindHostExecution(binding));
    let wireAttempts = 0;
    hub.sendAndWait.mockImplementation(async (peer, envelope, _stream, options) => {
      // The production hub's existing boundary: write submitted before running
      // authorizeBeforeSend. These are real outbox bytes, with no network IO.
      if (proof !== 'missing') outboxRecordSubmitted(envelope, peer,
        proof === 'wrong-cid' ? { ...options.hostBinding, cid: 'another-conversation' } : options.hostBinding);
      if (proof === 'unreadable') fs.appendFileSync(outboxFilePath(), '{torn');
      await options.authorizeBeforeSend();
      wireAttempts += 1;
      return { text: 'proved host reply' };
    });
    try {
      const result = await runP3394GatewayTurn({ ...baseInput, executionId: 'actual-execution', turnId: 'actual-ui-turn' });
      if (proof === 'valid') { expect(result.text).toBe('proved host reply'); expect(wireAttempts).toBe(1); }
      else { expect(result).toMatchObject({ text: '', failureKind: 'config', deliveryPhase: 'pre_send' }); expect(wireAttempts).toBe(0); }
    } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
  });
  it('never substitutes an execution id for an absent actual UI turn in the host guarantee', async () => {
    vi.stubEnv('COGSEED_P3394_CONVERSATION', '0');
    mocks.getP3394BridgeHandle.mockReturnValue({ ownerUserId: 'user-1', assertCurrentAccount: () => {} });
    const result = await runP3394GatewayTurn({ ...baseInput, executionId: 'actual-execution' });
    expect(result).toMatchObject({ failureKind: 'config', deliveryPhase: 'pre_send' }); expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('never fabricates a UI turn for declared host execution even with durable conversation binding', async () => {
    vi.stubEnv('COGSEED_P3394_CONVERSATION', '1');
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'] }]);
    const result = await runP3394GatewayTurn({ ...baseInput, executionId: 'actual-execution' });
    expect(result).toMatchObject({ failureKind: 'config', deliveryPhase: 'pre_send' }); expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  describe('W3a WorkBuddy fatal auth', () => {
    it('maps the actual shim/runtime/admitted handler error receipt to infrastructure/runtime failure with empty body', async () => {
      const { runW3a, parseShimFrames, gatewayHarness } = require('../fixtures/shim-cancel-driver.cjs');
      const capture = runW3a('auth');
      const h = gatewayHarness(vi);
      h.admit();
      h.deliver.mockImplementation(() => parseShimFrames(capture.frames).completion);
      await h.run();
      expect(h.replies).toHaveLength(1);
      expect(h.remember).not.toHaveBeenCalled();
      mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'workbuddy', endpoints: ['http://fake'] }]);
      hub.sendAndWait.mockResolvedValue({ text: h.replies[0].text });
      const events: any[] = [];
      const result = await runP3394GatewayTurn({ ...baseInput, cli: 'workbuddy', agent: { ...baseInput.agent, name: 'WorkBuddy' }, onProcess: (event) => events.push(event) });
      expect(h.replies[0].text).toBe('[p3394_gateway_error] p3394_workbuddy_auth_required');
      expect(result).toMatchObject({ text: '', error: 'p3394_workbuddy_auth_required', infrastructureFailure: true, failureKind: 'runtime', failureCode: 'p3394_gateway_error' });
      expect(events.filter(e => e.type === 'delta' || e.type === 'final')).toEqual([]);
      expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
      expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    });
  });

  it('routes openclaw-style progress frames to the process rail and still lands the final text', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    // openclaw 网关：运行中只发 progress 帧（[skills]/[tools] 过程日志），
    // 正文由终态回复一次性落地。progress 不得置 streamed，否则正文会被吞掉。
    hub.sendAndWait.mockImplementation(async (_nodeId, _envelope, onStream) => {
      onStream?.({ text: '[tools] run bash build', kind: 'progress', envelope: {} as never, sequence: 1 });
      onStream?.({ text: '[skills] web_search', kind: 'progress', envelope: {} as never, sequence: 2 });
      return { text: 'final openclaw reply' };
    });
    const processes: Array<{ type: string; text: string }> = [];
    const result = await runP3394GatewayTurn({ ...baseInput, onProcess: (event) => { processes.push(event as never); } });

    expect(result.text).toBe('final openclaw reply');
    expect(result.metrics).toBeTypeOf('object');
    // 过程日志进 process rail（progress 事件），每条一行。
    expect(processes.filter((e) => e.type === 'progress' && e.text === '[tools] run bash build')).toHaveLength(1);
    expect(processes.filter((e) => e.type === 'progress' && e.text === '[skills] web_search')).toHaveLength(1);
    // 正文不因 progress 帧丢失：终态回复仍以 delta 一次性落地。
    expect(processes.filter((e) => e.type === 'delta' && e.text === 'final openclaw reply')).toHaveLength(1);
  });

  it('rebinds an online managed gateway to the authorized conversation workspace before sending', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    expect(mocks.startExternalGateway).toHaveBeenCalledWith(expect.objectContaining({ workspaceRoot: '/new-workspace' }));
    expect(mocks.startExternalGateway.mock.invocationCallOrder[0]).toBeLessThan(hub.sendAndWait.mock.invocationCallOrder[0]);
  });

  it('keeps the same managed workspace and unmanaged peers unchanged', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/same-workspace' }]);
    expect((await runP3394GatewayTurn({ ...baseInput, workingDir: '/same-workspace' })).text).toBe('hermes reply');
    mocks.listExternalGateways.mockReturnValue([]);
    expect((await runP3394GatewayTurn({ ...baseInput, workingDir: '/other-workspace' })).text).toBe('hermes reply');
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('does not restart a gateway serving another task when the requested workspace differs', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    hub.isPeerBusy.mockReturnValue(true);
    const result = await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    expect(result.failureCode).toBe('p3394_gateway_workspace_busy');
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it.each(['/old-workspace', '/third-workspace'])('reserves the peer across detection so a competing %s turn cannot send or rebind', async competingRoot => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    let finishDetection!: (value: unknown) => void;
    let detectionStarted!: () => void;
    const started = new Promise<void>(resolve => { detectionStarted = resolve; });
    mocks.detectOne.mockImplementationOnce(() => {
      detectionStarted();
      return new Promise(resolve => { finishDetection = resolve; });
    });
    // Model the real hub admission guard; its atomic waiter handoff has a
    // separate real-HTTP contract test in outbound-hub.test.ts.
    hub.sendAndWait.mockImplementation(async () => {
      if (workspaceReserved) throw new Error('p3394_gateway_workspace_busy');
      return { text: 'hermes reply' };
    });
    const first = runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    await started;
    try {
      const competing = await runP3394GatewayTurn({ ...baseInput, cid: 'other-cid', workingDir: competingRoot });
      expect(competing).toMatchObject({ failureKind: 'config', failureCode: 'p3394_gateway_workspace_busy' });
      expect(hub.sendAndWait).toHaveBeenCalledTimes(competingRoot === '/old-workspace' ? 1 : 0);
      expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    } finally {
      finishDetection({ path: '/usr/local/bin/hermes' });
      await first;
    }
    expect(mocks.startExternalGateway).toHaveBeenCalledTimes(1);
    expect(workspaceReserved).toBe(false);
  });

  it('keeps reservation through manager startup and denies a different-root coalesced start', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    let finishStart!: (value: unknown) => void;
    let notifyStart!: () => void;
    const started = new Promise<void>(resolve => { notifyStart = resolve; });
    mocks.startExternalGateway.mockImplementationOnce(() => {
      notifyStart();
      return new Promise(resolve => { finishStart = resolve; });
    });
    const first = runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    await started;
    try {
      expect(await runP3394GatewayTurn({ ...baseInput, cid: 'other-cid', workingDir: '/third-workspace' }))
        .toMatchObject({ failureCode: 'p3394_gateway_workspace_busy' });
      expect(mocks.startExternalGateway).toHaveBeenCalledTimes(1);
      expect(hub.sendAndWait).not.toHaveBeenCalled();
    } finally {
      finishStart({ ok: true, value: { workspace_root: '/new-workspace' } });
      await first;
    }
    expect(workspaceReserved).toBe(false);
  });

  it.each(['/other-workspace', 'relative-root', undefined])('rejects a manager result rooted at %s without sending and releases admission', async workspaceRoot => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    mocks.startExternalGateway.mockResolvedValue({ ok: true, value: { workspace_root: workspaceRoot } });
    const result = await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    expect(result).toMatchObject({ failureKind: 'config', failureCode: 'p3394_gateway_workspace_mismatch' });
    expect(hub.sendAndWait).not.toHaveBeenCalled();
    expect(mocks.startExternalGateway).toHaveBeenCalledTimes(1);
    expect(workspaceReserved).toBe(false);
  });

  it.each(['detect', 'start'])('rechecks abort after %s and releases the reservation without sending', async phase => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    const controller = new AbortController();
    if (phase === 'detect') mocks.detectOne.mockImplementationOnce(async () => {
      controller.abort();
      return { path: '/usr/local/bin/hermes' };
    });
    else mocks.startExternalGateway.mockImplementationOnce(async () => {
      controller.abort();
      return { ok: true, value: { workspace_root: '/new-workspace' } };
    });
    expect(await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace', signal: controller.signal }))
      .toMatchObject({ aborted: true, deliveryPhase: 'pre_send' });
    if (phase === 'detect') expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    expect(hub.sendAndWait).not.toHaveBeenCalled();
    expect(workspaceReserved).toBe(false);
  });

  it.each(['detect', 'start'])('releases reservation when %s throws', async phase => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    (phase === 'detect' ? mocks.detectOne : mocks.startExternalGateway).mockRejectedValueOnce(new Error('synthetic failure'));
    const result = await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' });
    expect(result.error).toContain('synthetic failure');
    expect(workspaceReserved).toBe(false);
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('releases admission when the manager returns a failed start', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    mocks.listExternalGateways.mockReturnValue([{ cli: 'hermes', running: true, workspace_root: '/old-workspace' }]);
    mocks.startExternalGateway.mockResolvedValueOnce({ ok: false, error: 'synthetic start failure' });
    expect(await runP3394GatewayTurn({ ...baseInput, workingDir: '/new-workspace' }))
      .toMatchObject({ failureCode: 'p3394_gateway_start_failed' });
    expect(workspaceReserved).toBe(false);
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('waits for a busy session to drain instead of failing on p3394_session_conflict', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    // 第一次 sendAndWait：同一会话上一轮仍在途 → 冲突；等待会话排空后重发成功。
    hub.sendAndWait
      .mockRejectedValueOnce(new Error('p3394_session_conflict'))
      .mockResolvedValueOnce({ text: 'hermes second reply' });
    const processes: Array<{ type: string; text: string }> = [];
    const result = await runP3394GatewayTurn({ ...baseInput, onProcess: (event) => { processes.push(event as never); } });

    expect(result.text).toBe('hermes second reply');
    expect(result.metrics).toBeTypeOf('object');
    expect(hub.sendAndWait).toHaveBeenCalledTimes(2);
    expect(hub.waitForSessionFree).toHaveBeenCalledTimes(1);
    // 排队等待时给用户进度提示，而不是静默判死。
    expect(processes.some((event) => event.type === 'progress' && /上一轮对话尚未完成/.test(event.text))).toBe(true);
  });

  it('retains the envelope when retrying after a conflict', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    // 每次 buildEnvelope 都返回新 message_id（幂等键随之更新），session_id 保持稳定。
    let call = 0;
    mocks.buildP3394OutboundEnvelope.mockImplementation(() => {
      call += 1;
      return {
        spec_version: 'p3394/1.0', message_id: 'msg-rebuilt-' + call, session_id: 'ses-1', task_id: 'tsk-rebuilt-' + call,
        kind: 'task', performative: 'request', sender: { agent_id: 'cogseed' }, recipients: [{ agent_id: 'hermes' }],
        payload: { parts: [{ type: 'text', text: 'hi' }] }, idempotency_key: 'idem-rebuilt-' + call,
      };
    });
    hub.sendAndWait
      .mockRejectedValueOnce(new Error('p3394_session_conflict'))
      .mockResolvedValueOnce({ text: 'hermes second reply' });

    const result = await runP3394GatewayTurn({ ...baseInput, onProcess: () => {} });

    expect(result.text).toBe('hermes second reply');
    expect(result.metrics).toBeTypeOf('object');
    expect(call).toBe(1);
    const firstEnvelope = hub.sendAndWait.mock.calls[0][1] as { message_id: string; session_id: string };
    const secondEnvelope = hub.sendAndWait.mock.calls[1][1] as { message_id: string; session_id: string };
    // Conflict is pre-send: retain the exact attempt envelope.
    expect(secondEnvelope).toBe(firstEnvelope);
    expect(secondEnvelope.session_id).toBe(firstEnvelope.session_id);
  });

  it('bails out with aborted when the user cancels while waiting for the busy session', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    const controller = new AbortController();
    hub.sendAndWait.mockRejectedValue(new Error('p3394_session_conflict'));
    // 等待期间用户取消：waitForSessionFree 立即放行（abort），turn 必须返回
    // aborted 而不是继续等/再发。
    hub.waitForSessionFree.mockImplementation(async () => { controller.abort(); return true; });

    const result = await runP3394GatewayTurn({ ...baseInput, signal: controller.signal });

    expect(result.text).toBe('');
    expect(result.aborted).toBe(true);
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
  });

  it('reports the original conflict when the busy session never drains', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    hub.sendAndWait.mockRejectedValue(new Error('p3394_session_conflict'));
    hub.waitForSessionFree.mockResolvedValue(false); // 上一轮一直未回，等待超限

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.failureCode).toBe('p3394_send_failed');
    expect(result.infrastructureFailure).toBe(true);
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
  });

  it('fails fast with p3394_cli_not_found when the CLI is not installed (no binary path)', async () => {
    mocks.detectOne.mockResolvedValueOnce({ type: 'hermes', path: null, version: null, available: false, error: 'not_found' });

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.failureCode).toBe('p3394_cli_not_found');
    // Missing CLI is user-actionable and nothing ran: config, not runtime.
    expect(result.failureKind).toBe('config');
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('forwards only a valid gateway PID to the coordinator after activity, never to the process feed', async () => {
    for (const gateway_pid of [undefined, '123', true, [123], 0, -1, 1.5, process.pid]) {
      mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://unused'], gateway_pid }]);
      const observed: unknown[] = [];
      const feed: unknown[] = [];
      const result = await runP3394GatewayTurn({
        ...baseInput,
        onCoordinatorActivity: event => observed.push(event.kind),
        onProcessInfo: pid => observed.push(pid),
        onProcess: event => feed.push(event),
      });
      expect(result.text).toBe('hermes reply');
      expect(observed).toEqual(gateway_pid === process.pid ? ['activity', process.pid] : ['activity']);
      expect(feed.length).toBeGreaterThan(0);
      expect(JSON.stringify(feed)).not.toMatch(/"(gateway_)?pid"/i);
    }
  });

  it('returns the node reply when the peer is already online', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.text).toBe('hermes reply');
    expect(result.metrics).toBeTypeOf('object');
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
  });

  it('auto-starts the managed gateway when the node is offline and retries successfully', async () => {
    const result = await runP3394GatewayTurn(baseInput);

    expect(result.text).toBe('hermes reply');
    expect(result.metrics).toBeTypeOf('object');
    expect(mocks.startExternalGateway).toHaveBeenCalledTimes(1);
    expect(mocks.startExternalGateway).toHaveBeenCalledWith(expect.objectContaining({ cli: 'hermes', binPath: '/usr/local/bin/hermes', alias: 'Hermes' }));
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['pre_send', undefined, 'p3394_cancel_persistence_failed'],
    ['uncertain', 'failed', 'p3394_cancel_delivery_failed'],
    ['uncertain', 'delivered', 'p3394_aborted'],
  ] as const)('F3a SPEC P1/P2 carries actual abort phase %s / %s', async (deliveryPhase, cancelDelivery, message) => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://fake'] }]);
    const ac = new AbortController();
    hub.sendAndWait.mockImplementationOnce(async () => {
      ac.abort();
      throw Object.assign(new Error(message), { aborted: true, deliveryPhase, ...(cancelDelivery ? { cancelDelivery } : {}) });
    });
    const result = await runP3394GatewayTurn({ ...baseInput, signal: ac.signal, executionId: 'turn-t1', turnId: 't1' });
    expect(result).toMatchObject({ aborted: true, deliveryPhase });
    if (cancelDelivery) expect(result.cancelDelivery).toBe(cancelDelivery);
    if (message !== 'p3394_aborted') expect(result.failureCode).toBe(message);
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('F3a never relaunches after an ambiguous wire failure', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://fake'] }]);
    hub.sendAndWait.mockRejectedValueOnce(new Error('ECONNRESET after accepted task'));
    const result = await runP3394GatewayTurn({ ...baseInput, executionId: 'turn-t1', turnId: 't1' });
    expect(result.failureCode).toBe('p3394_execution_uncertain');
    expect(hub.sendAndWait).toHaveBeenCalledTimes(1);
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('F3a session conflict retains the one exact envelope and local binding', async () => {
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://fake'] }]);
    hub.sendAndWait.mockRejectedValueOnce(new Error('p3394_session_conflict'));
    const ac = new AbortController();
    await runP3394GatewayTurn({ ...baseInput, executionId: 'turn-t1', turnId: 't1', runId: 'r1', signal: ac.signal });
    expect(mocks.buildP3394OutboundEnvelope).toHaveBeenCalledTimes(1);
    const sourceKey = mocks.buildP3394OutboundEnvelope.mock.calls[0][2];
    expect(sourceKey).not.toContain(baseInput.cid);
    expect(sourceKey).not.toContain('turn-t1');
    expect(hub.sendAndWait.mock.calls[0][1]).toBe(hub.sendAndWait.mock.calls[1][1]);
    expect(hub.sendAndWait.mock.calls[1][3]).toMatchObject({ signal: ac.signal,
      hostBinding: { uid: 'user-1', cid: 'cid-1', actorId: 'agent-ext-1', turnId: 't1', executionId: 'turn-t1', runId: 'r1' } });
  });

  it('recovers once on a recoverable transport error and then succeeds', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    hub.sendAndWait
      .mockRejectedValueOnce(Object.assign(new Error('manifest connection refused'), { deliveryPhase: 'pre_send', recoveryAllowed: true }))
      .mockResolvedValueOnce({ text: 'hermes after restart' });

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.text).toBe('hermes after restart');
    expect(result.metrics).toBeTypeOf('object');
    expect(mocks.startExternalGateway).toHaveBeenCalledTimes(1);
    expect(hub.sendAndWait).toHaveBeenCalledTimes(2);
  });

  it('rejects an empty CLI with p3394_unsupported_cli', async () => {
    const result = await runP3394GatewayTurn({ ...baseInput, cli: '' });

    expect(result.failureCode).toBe('p3394_unsupported_cli');
    expect(result.failureKind).toBe('runtime');
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('returns p3394_node_offline for unmanaged offline nodes without auto-start', async () => {
    // cli 不是已知 preset → 无托管网关可自愈。
    mocks.p3394ExternalGatewayIdFor.mockReturnValueOnce(null);

    const result = await runP3394GatewayTurn({ ...baseInput, cli: 'custom-agent' });

    expect(result.failureCode).toBe('p3394_node_offline');
    expect(result.failureKind).toBe('config');
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('returns p3394_gateway_start_failed when the managed gateway cannot start', async () => {
    mocks.startExternalGateway.mockResolvedValueOnce({ ok: false, error: 'p3394_gateway_script_missing' });

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.failureCode).toBe('p3394_gateway_start_failed');
    expect(result.failureKind).toBe('config');
    expect(hub.sendAndWait).not.toHaveBeenCalled();
  });

  it('maps an unrecoverable send failure to p3394_send_failed with infrastructure flag', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    hub.sendAndWait.mockRejectedValueOnce(new Error('p3394_reply_timeout'));

    const result = await runP3394GatewayTurn(baseInput);

    expect(result.failureCode).toBe('p3394_reply_timeout');
    expect(result.infrastructureFailure).toBe(true);
    expect(mocks.startExternalGateway).not.toHaveBeenCalled();
  });

  it('passes the working directory through to the outbound envelope extensions', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    const result = await runP3394GatewayTurn({ ...baseInput, workingDir: '/tmp/proj-a' });

    expect(result.text).toBe('hermes reply');
    // 信封必须携带工作目录，否则外部 agent 会退回根目录 `/`。
    const [, , , opts] = mocks.buildP3394OutboundEnvelope.mock.calls[0] as unknown as [string, string, string, { workingDir?: string }];
    expect(opts?.workingDir).toBe('/tmp/proj-a');
  });

  it('uses the same workspace scope for two requests, with task-specific reply destinations', async () => {
    const assertCurrent = vi.fn();
    mocks.captureWorkspaceScope.mockResolvedValue({ key: 'assistant-space', assertCurrent });
    mocks.listP3394Peers.mockResolvedValue([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    await runP3394GatewayTurn({ ...baseInput, prompt: 'review the report' });
    await runP3394GatewayTurn({ ...baseInput, cid: 'cid-2', prompt: 'review the contract' });
    expect(mocks.buildP3394OutboundEnvelope.mock.calls.map(([, , , options]) => options))
      .toEqual([{ scopeKey: 'assistant-space' }, { scopeKey: 'assistant-space' }]);
    expect(mocks.bindSessionCid).not.toHaveBeenCalled();
    expect(hub.sendAndWait.mock.calls.map(call => (call as unknown as Parameters<import('../../../../src/main/features/p3394_bridge/outbound-hub').P3394OutboundHub['sendAndWait']>)[3]?.replyConversation))
      .toEqual([{ uid: 'user-1', cid: 'cid-1' }, { uid: 'user-1', cid: 'cid-2' }]);
    const options = vi.mocked(hub.sendAndWait).mock.calls[1] as unknown as [unknown, unknown, unknown, { authorizeBeforeSend(): Promise<() => void> }];
    const authorize = await options[3].authorizeBeforeSend();
    assertCurrent.mockImplementationOnce(() => { throw new Error('workspace changed'); });
    expect(authorize).toThrow('p3394_original_conversation_unproven');
  });

  it('forwards message references to the envelope metadata slot (T1)', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    // T1 引用信封化：quote/@ 的引用快照透传给信封构造（落
    // payload.metadata.references），对端网关可程序化消费。
    const references = [
      { source_cid: 'cid-src', source_msg_id: 'm-9', from_actor: 'user', from_name: '测试用户乙', source_ts: 't1', text: '被引用的历史消息' },
    ];
    await runP3394GatewayTurn({ ...baseInput, references });
    const [, , , opts] = mocks.buildP3394OutboundEnvelope.mock.calls[0] as unknown as [string, string, string, { references?: unknown[] }];
    expect(Array.isArray(opts?.references)).toBe(true);
    expect(opts!.references).toHaveLength(1);
    expect(opts!.references![0]).toMatchObject({ source_cid: 'cid-src', source_msg_id: 'm-9', from_actor: 'user' });

    // 无引用时不传字段（原行为）。
    mocks.buildP3394OutboundEnvelope.mockClear();
    await runP3394GatewayTurn({ ...baseInput });
    const [, , , noRefs] = mocks.buildP3394OutboundEnvelope.mock.calls[0] as unknown as [string, string, string, { references?: unknown[] }];
    expect(noRefs?.references).toBeUndefined();
  });

  // MA-01（验收报告 P1）：网关把 CLI/运行时异常包装成**普通回信**
  // `[p3394_gateway_error] <detail>`（p3394-gateway/gateway.cjs 的 postReply）。
  // 不识别它就会走成功路径 → actor done、produced.messages=1 → 汇总计入贡献、
  // missing 为空、整体「全部完成」。真机复现：Codex 模型版本不兼容报错，同屏却
  // 显示 Codex「已完成」「1 项产出」「全部完成」。
  it('maps a gateway error reply to an explicit failure instead of a successful turn', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    hub.sendAndWait.mockResolvedValue({ text: '[p3394_gateway_error] Unexpected model version: gpt-5 is not available' });

    const processes: Array<{ type: string; text: string }> = [];
    const result = await runP3394GatewayTurn({ ...baseInput, onProcess: (event) => { processes.push(event as never); } });

    expect(result.text).toBe('');
    expect(result.error).toContain('Unexpected model version');
    expect(result.failureCode).toBe('p3394_gateway_error');
    expect(result.failureKind).toBe('runtime');
    expect(result.infrastructureFailure).toBe(true);
    // 错误信不是成果：不得作为 delta/final 正文落地。
    expect(processes.filter((e) => e.type === 'delta' || e.type === 'final')).toHaveLength(0);
  });

  it('detects the gateway error reply when the gateway prefixes it with whitespace', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    hub.sendAndWait.mockResolvedValue({ text: '\n  [p3394_gateway_error] spawn workbuddy ENOENT workbuddy' });
    const result = await runP3394GatewayTurn({ ...baseInput });
    expect(result.failureCode).toBe('p3394_gateway_error');
    expect(result.error).toContain('ENOENT');
    expect(result.text).toBe('');
  });

  it('does not treat a reply that merely mentions the marker as a failure', async () => {
    mocks.listP3394Peers.mockResolvedValueOnce([{ agent_id: 'hermes', endpoints: ['http://127.0.0.1:9100'] }]);
    // look-alike：agent 在正文里讨论这条协议（标记不在开头）→ 仍是正常回复。
    hub.sendAndWait.mockResolvedValue({ text: '网关失败时会回一条 [p3394_gateway_error] 前缀的错误信，我已按这个约定处理。' });
    const result = await runP3394GatewayTurn({ ...baseInput });
    expect(result.error).toBeUndefined();
    expect(result.text).toContain('[p3394_gateway_error]');
  });
});

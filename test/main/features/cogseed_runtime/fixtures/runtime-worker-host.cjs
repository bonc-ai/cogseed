const assert = require('node:assert/strict');
const { join } = require('node:path');
const { app } = require('electron');

const [, , root, profile, mode] = process.argv;
app.setPath('userData', profile);
process.env.COGSEED_WORKSPACE_ROOT = join(profile, 'data');
process.env.COGSEED_VARIANT_BASE_DIR = join(profile, 'variants');
if (mode === 'message-port') process.env.COGSEED_RUNTIME_ACCEPTANCE_TRANSPORT = mode;
else delete process.env.COGSEED_RUNTIME_ACCEPTANCE_TRANSPORT;
process.env.COGSEED_COGSEED_RUNTIME_TEST_ECHO = '1';
delete process.env.COGSEED_COGSEED_RUNTIME_TEST_HOST_ECHO;

require(require.resolve('tsx/cjs', { paths: [root] }));
require(require.resolve('tsx/esm/api', { paths: [root] })).register();
const load = relative => require(join(root, 'src', 'main', relative));
const uid = 'runtime-host-fixture';

async function waitFor(read, label) {
  const deadline = Date.now() + 7_000;
  while (Date.now() < deadline) {
    const value = await read();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(label);
}

async function collect(stream) {
  const events = [];
  for await (const frame of stream) events.push(frame);
  return events;
}

function utilityPid() {
  return app.getAppMetrics().find(metric => metric.type === 'Utility' && metric.name === 'CogSeed Runtime')?.pid;
}

app.whenReady().then(async () => {
  load('features/users.ts').activateUser(uid);
  const { createCogSeedRuntimeController } = load('features/cogseed_backend/runtime-controller.ts');
  const { createCogSeedTask, readCogSeedTask } = load('features/cogseed_backend/task-store.ts');
  const { readRuntimeResultContent } = load('features/cognition/runtime-result-content.ts');
  const { createNativeRuntimeSession } = load('features/cogseed_runtime/kernel/session-store.ts');
  async function runOriginalController(label, prompt, { seedNativeSession = false } = {}) {
    const controller = createCogSeedRuntimeController();
    try {
      const { conversation_id: conversationId } = await load('features/chats.ts').createConversation(uid, { title: 'Runtime transport acceptance' });
      const input = { requestId: `req-runtime-host-${label}`, task: prompt, conversationId };
      let task;
      if (seedNativeSession) {
        // The host-echo executor skips session initialization. Seed the real
        // kernel header before launch so the product router reads it normally.
        const planned = (await createCogSeedTask(uid, { ...input, initialStatus: 'planned' })).task;
        await createNativeRuntimeSession(uid, planned.runtimeSessionId, planned.createdAt);
        task = await controller.startPlannedCogSeedTask(uid, planned.taskId, { ...input, requestId: `${input.requestId}-launch` });
      } else {
        task = await controller.startCogSeedTask(uid, input);
      }
      const persisted = await waitFor(async () => {
        const row = await readCogSeedTask(uid, task.taskId);
        if (row?.status === 'failed') throw new Error(row.error || 'Original controller task failed');
        return row?.status === 'completed' && row;
      }, 'Original controller did not persist the terminal');
      const result = await readRuntimeResultContent(uid, task.taskId);
      assert.equal(result.source.requestId, persisted.requestId);
      assert.equal(result.source.runtimeSessionId, persisted.runtimeSessionId);
      assert.equal(Boolean(utilityPid()), mode === 'message-port', 'Unexpected worker process transport');
      return result.content.text;
    } finally {
      await controller.shutdown();
      await waitFor(() => !utilityPid(), 'Previous Utility Process did not exit');
    }
  }

  const prompt = 'Runtime host fixture terminal';
  assert.equal(await runOriginalController('fixture', prompt), prompt);
  delete process.env.COGSEED_COGSEED_RUNTIME_TEST_ECHO;
  process.env.COGSEED_COGSEED_RUNTIME_TEST_HOST_ECHO = '1';
  const published = await runOriginalController('original-publish', JSON.stringify({
    hostTools: [{ name: 'publish_outputs', input: { paths: [] } }],
  }), { seedNativeSession: true });
  const receipt = JSON.parse(published);
  assert.deepEqual(receipt.map(item => ({ name: item.name, result: JSON.parse(item.content) })), [
    { name: 'publish_outputs', result: { published: 0, inLibrary: 0, requested: 0, results: [] } },
  ]);

  const { createRuntimeWorkerService } = load('features/cogseed_runtime/worker-process.ts');
  const { COGSEED_AGENT_RUNTIME_PROTOCOL_VERSION: version } = load('features/cogseed_runtime/protocol.ts');
  const request = label => ({
    type: 'run', protocol_version: version, user_id: uid,
    request_id: `req-runtime-host-${label}`, runtime_session_id: `mruntime-host-${label}`,
    task: JSON.stringify({ hostTools: [{ name: 'publish_outputs' }] }), context: [], attachments: [],
  });
  const hostCalls = [];
  const service = createRuntimeWorkerService({
    hostToolHandler(call, { request, signal }) {
      assert.equal(call.request_id, request.request_id);
      assert.equal(call.runtime_session_id, request.runtime_session_id);
      assert.ok(call.call_id);
      hostCalls.push(call);
      if (call.request_id.endsWith('-cancel') || call.request_id.endsWith('-disconnect')) {
        return new Promise(resolve => signal.addEventListener('abort', () => resolve({ content: 'cancelled', isError: true }), { once: true }));
      }
      return Promise.resolve({ content: 'correlated host result' });
    },
  });
  try {
    const completed = await collect(service.run(request('callback')));
    assert.equal(completed.at(-1)?.status, 'completed');
    assert.deepEqual(JSON.parse(completed.at(-1)?.text), [{ name: 'publish_outputs', content: 'correlated host result' }]);

    const cancellation = new AbortController();
    const cancelled = collect(service.run(request('cancel'), { signal: cancellation.signal }));
    await waitFor(() => hostCalls.length === 2, 'No in-flight host tool to cancel');
    cancellation.abort();
    assert.equal((await cancelled).at(-1)?.status, 'cancelled');

    if (mode === 'message-port') {
      const originalPid = utilityPid();
      assert.ok(originalPid);
      const disconnected = assert.rejects(collect(service.run(request('disconnect'))), /disconnect|exited/i);
      await waitFor(() => hostCalls.length === 3, 'No in-flight host tool to interrupt');
      process.kill(originalPid);
      await disconnected;
      assert.equal(hostCalls.length, 3, 'Interrupted request must never dispatch again');
      const recovered = await collect(service.run(request('recovery')));
      assert.equal(recovered.at(-1)?.status, 'completed');
      assert.equal(hostCalls.length, 4);
      assert.notEqual(utilityPid(), originalPid);
    }
  } finally {
    await service.shutdown();
  }
}).then(() => app.exit(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  app.exit(1);
});

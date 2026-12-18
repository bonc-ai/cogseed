const assert = require('node:assert/strict');
const { on, once } = require('node:events');
const { join } = require('node:path');
const { app, MessageChannelMain, utilityProcess } = require('electron');

const root = process.argv[2];
const version = Number(process.argv[3]);
const hostTools = process.argv[4] === 'host-tools';
const deadline = AbortSignal.timeout(5500);

app.whenReady().then(async () => {
  const worker = utilityProcess.fork(join(root, 'bin', 'cogseed-runtime-worker.cjs'), [], {
    env: {
      ...process.env, COGSEED_PC_DIR: root,
      COGSEED_COGSEED_RUNTIME_TEST_ECHO: hostTools ? '0' : '1',
      COGSEED_COGSEED_RUNTIME_TEST_HOST_ECHO: hostTools ? '1' : '0',
    },
    stdio: 'pipe',
    serviceName: 'Runtime transport fixture',
  });
  worker.stderr?.on('data', chunk => process.stderr.write(chunk));
  const { port1: host, port2: child } = new MessageChannelMain();
  const replies = on(host, 'message', { signal: deadline, close: ['close'] });
  host.start();
  worker.postMessage({ type: 'connect-runtime' }, [child]);
  let stage = 'handshake';

  async function receive() {
    const frame = await replies.next();
    assert.equal(frame.done, false, 'Runtime port closed before delivering a result');
    return frame.value[0].data;
  }

  function request(label, task) {
    return {
      type: 'run', protocol_version: version, user_id: 'fixture-user',
      request_id: `req-utility-${label}`, runtime_session_id: `mruntime-utility-${label}`,
      task, context: [], attachments: [],
    };
  }

  async function requestHostTool(label) {
    const run = request(label, JSON.stringify({ hostTools: [{ name: 'publish_outputs' }] }));
    host.postMessage(run);
    assert.equal((await receive()).status, 'started');
    const call = await receive();
    assert.equal(call.type, 'host_tool_call');
    assert.equal(call.name, 'publish_outputs');
    assert.equal(call.request_id, run.request_id);
    assert.equal(call.runtime_session_id, run.runtime_session_id);
    assert.ok(call.call_id);
    return { request_id: call.request_id, runtime_session_id: call.runtime_session_id, call_id: call.call_id };
  }

  try {
    host.postMessage({ type: 'hello', protocol_version: version, capabilities: ['host-call-cancel-v1'] });
    const hello = await receive();
    assert.equal(hello.protocol_version, version);
    if (hostTools) {
      assert.ok(hello.capabilities.includes('host-call-cancel-v1'));
      stage = 'correlated callback';
      const binding = await requestHostTool('callback');
      host.postMessage({ ...binding, type: 'host_tool_result', runtime_session_id: 'mruntime-foreign', content: 'wrong' });
      host.postMessage({ ...binding, type: 'host_tool_result', content: 'valid' });
      const completed = await receive();
      assert.equal(completed.status, 'completed');
      assert.equal(completed.request_id, binding.request_id);
      assert.deepEqual(JSON.parse(completed.text), [{ name: 'publish_outputs', content: 'valid' }]);

      stage = 'in-flight cancellation';
      const cancellation = await requestHostTool('cancel');
      host.postMessage({ type: 'cancel', request_id: cancellation.request_id });
      assert.deepEqual(await receive(), { ...cancellation, type: 'host_tool_cancel', reason: 'user_cancel' });
      const cancelled = await receive();
      assert.equal(cancelled.request_id, cancellation.request_id);
      assert.equal(cancelled.status, 'cancelled');

      stage = 'child exit after disconnect';
      await requestHostTool('disconnect');
      const childExited = once(worker, 'exit', { signal: deadline });
      host.close();
      assert.deepEqual(await childExited, [0]);
      return;
    }
    host.postMessage(request('port', 'utility transport fixture'));
    assert.equal((await receive()).status, 'started');
    const completed = await receive();
    assert.equal(completed.request_id, 'req-utility-port');
    assert.equal(completed.runtime_session_id, 'mruntime-utility-port');
    assert.equal(completed.status, 'completed');
    assert.equal(completed.text, 'utility transport fixture');
    host.postMessage({ type: 'shutdown' });
    assert.equal((await replies.next()).done, true);
  } catch (error) {
    throw new Error(`Runtime port fixture failed during ${stage}: ${error.message}`, { cause: error });
  } finally {
    host.close();
    worker.kill();
  }
}).then(() => app.exit(0), error => {
  process.stderr.write(String(error.stack || error) + '\n');
  app.exit(1);
});

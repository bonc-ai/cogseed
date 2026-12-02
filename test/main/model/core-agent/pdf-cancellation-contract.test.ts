import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as asyncFs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { AgentRunner } from '../../../../src/core-agent/src/agent/runner';
import { createConfig } from '../../../../src/core-agent/src/config/loader';
import { ProviderRegistry } from '../../../../src/core-agent/src/providers/registry';
import type { CompletionResult, LLMProvider } from '../../../../src/core-agent/src/providers/base';
import type { AgentRunEvent } from '../../../../src/core-agent/src/agent/types';
import type { AgentTool } from '../../../../src/core-agent/src/tools/base';

// Only host boundaries are mocked: both local tools, the exporter and Core run for real.
vi.mock('../../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../../../src/main/features/permissions', () => ({
  getLocalExecGranted: () => true,
  getLocalExecMode: () => 'all_files',
  localAccessAllowsOutsideWorkspace: () => false,
  localAccessRequiresSensitiveApproval: () => false,
}));
vi.mock('../../../../src/main/features/produced_output_hooks', () => ({
  producedDocumentFooterText: () => '', finalizeProducedArtifact: vi.fn(),
}));
const printToPDF = vi.fn<() => Promise<Buffer>>();
const windows: FakeBrowserWindow[] = [];
class FakeBrowserWindow {
  webContents = Object.assign(new EventEmitter(), {
    insertCSS: async () => 'css', printToPDF,
  });
  destroy = vi.fn();
  constructor() { windows.push(this); }
  async loadURL() { this.webContents.emit('did-finish-load'); }
}
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, mkdir: vi.fn(actual.mkdir), writeFile: vi.fn(actual.writeFile) };
});

vi.mock('electron', () => ({ BrowserWindow: FakeBrowserWindow }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function runnerFor(tool: AgentTool, input: Record<string, unknown>) {
  const response: CompletionResult = {
    content: [{ type: 'tool_use', id: 'pdf-one', name: tool.name, input }],
    stopReason: 'tool_use', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 }, model: 'fixture-model',
  };
  const provider: LLMProvider = {
    id: 'fixture', name: 'In-memory PDF fixture', complete: async () => response,
    async *stream() {
      yield { type: 'message_start' };
      yield { type: 'tool_use_start', id: 'pdf-one', name: tool.name };
      yield { type: 'tool_use_delta', id: 'pdf-one', input: JSON.stringify(input) };
      yield { type: 'tool_use_end', id: 'pdf-one' };
      yield { type: 'message_end', ...response };
    }, validateAuth: async () => true,
  };
  const providers = new ProviderRegistry();
  providers.registerFactory('fixture', () => provider);
  return new AgentRunner({
    providers, config: createConfig({ agent: { defaultProvider: 'fixture', defaultModel: 'fixture-model' } }),
    tools: [tool], toolAllowlist: [tool.name],
  });
}

let tmpDir: string;
beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-pdf-contract-'));
  windows.length = 0;
  printToPDF.mockReset().mockResolvedValue(Buffer.from('%PDF contract'));
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function setup(name: string) {
  const { createLocalTools } = await import('../../../../src/main/model/core-agent/local-tools');
  const onFileWritten = vi.fn();
  const tool = createLocalTools({ extraRoots: [tmpDir], onFileWritten }).find(tool => tool.name === name)!;
  const execute = vi.spyOn(tool, 'execute'); // Observe the original implementation settling after Core stops.
  const out = path.join(tmpDir, 'output.pdf');
  const runner = runnerFor(tool, { path: out, markdown: '# Contract', html: '<html><body>Contract</body></html>' });
  const controller = new AbortController();
  const events: AgentRunEvent[] = [];
  const run = (async () => {
    for await (const event of runner.runStream({ message: 'Export PDF', workingDir: tmpDir, signal: controller.signal })) events.push(event);
  })();
  return { tool, execute, out, runner, controller, events, run, onFileWritten };
}

function expectAborted(events: AgentRunEvent[]) {
  expect(events.find(event => event.type === 'done')).toMatchObject({
    result: { meta: { aborted: true, error: { code: 'ABORT_ERR' } } },
  });
}
function results(runner: AgentRunner) {
  return runner.getSession().getMessages().flatMap(message => message.content.filter(content => content.type === 'tool_result'));
}

describe.each(['markdown_to_pdf', 'html_to_pdf'])('%s ↔ Core cancellation', name => {
  it('stops a pending print before commit and cannot write after the render is released', async () => {
    const entered = deferred<void>(), release = deferred<Buffer>();
    printToPDF.mockImplementationOnce(() => { entered.resolve(); return release.promise; });
    const test = await setup(name);
    await entered.promise;
    test.controller.abort();
    await test.run; // Must finish while printToPDF is still pending (no early handshake).
    const destroyedBeforeRelease = windows[0].destroy.mock.calls.length;
    release.resolve(Buffer.from('%PDF late'));
    await test.execute.mock.results[0].value;
    expect(destroyedBeforeRelease).toBe(1);
    expect(windows[0].webContents.eventNames()).toEqual([]);
    expect(fs.existsSync(test.out)).toBe(false);
    expect(test.onFileWritten).not.toHaveBeenCalled();
    expect(test.events.find(event => event.type === 'tool_end')).toMatchObject({ name, isError: true });
    expect(results(test.runner)).toEqual([expect.objectContaining({ toolUseId: 'pdf-one', isError: true })]);
    expectAborted(test.events);
  });

  it.each(['success', 'failure'] as const)('keeps the actual write %s receipt after commit while Core remains aborted', async outcome => {
    const writing = deferred<void>(), release = deferred<void>();
    const writeFile = asyncFs.writeFile;
    vi.spyOn(asyncFs, 'writeFile').mockImplementationOnce(async (...args) => {
      writing.resolve();
      await release.promise;
      if (outcome === 'failure') throw new Error('disk write failed');
      return writeFile(...args);
    });
    const test = await setup(name);
    await writing.promise; // Immediately after the exporter's commit handshake.
    test.controller.abort();
    await new Promise<void>(resolve => setImmediate(resolve));
    const endedBeforeWrite = test.events.some(event => event.type === 'tool_end' || event.type === 'done');
    release.resolve();
    await test.run;
    await test.execute.mock.results[0].value;
    expect(endedBeforeWrite).toBe(false);
    const receipt = outcome === 'success' ? `PDF written: ${test.out}` : 'Error generating PDF: disk write failed';
    const end = test.events.find(event => event.type === 'tool_end');
    expect(end).toMatchObject({ name, result: receipt });
    expect(results(test.runner)).toEqual([expect.objectContaining({ toolUseId: 'pdf-one', content: receipt })]);
    if (outcome === 'success') {
      expect(end).not.toMatchObject({ isError: true });
      expect(results(test.runner)[0]).not.toMatchObject({ isError: true });
      expect(fs.readFileSync(test.out, 'utf8')).toBe('%PDF contract');
      expect(test.onFileWritten).toHaveBeenCalledExactlyOnceWith(test.out);
    } else {
      expect(end).toMatchObject({ isError: true });
      expect(results(test.runner)[0]).toMatchObject({ isError: true });
      expect(test.onFileWritten).not.toHaveBeenCalled();
    }
    expect(windows[0].destroy).toHaveBeenCalledTimes(1);
    expectAborted(test.events);
  });
});

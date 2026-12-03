import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { AgentRunner } from '../src/agent/runner.js';
import { PersistentSession } from '../src/agent/persistent-session.js';
import { createConfig } from '../src/config/loader.js';
import { ProviderRegistry } from '../src/providers/registry.js';
import type { CompletionParams, LLMProvider } from '../src/providers/base.js';
import type { AgentRunEvent } from '../src/agent/types.js';
import type { Message, ToolResultContent } from '../src/shared/types.js';
import { readFileTool, writeFileTool } from '../src/tools/builtin.js';

// Two production paths together: default builtin reads/writes and durable
// sessions across a real process boundary. Only inference is scripted; no tool
// overrides, synthetic read evidence, raised guard or external API is used.
let root: string;
const repo = fileURLToPath(new URL('../../../', import.meta.url));
const results = (messages: Message[]): ToolResultContent[] => messages.flatMap(message =>
  message.content.filter((block): block is ToolResultContent => block.type === 'tool_result'));
const disk = async (file: string): Promise<Message[]> => (await fs.readFile(file, 'utf8'))
  .trim().split('\n').filter(Boolean).map(line => JSON.parse(line));

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'standalone-restart-')));
  vi.stubEnv('CORE_AGENT_AUTH_DIR', path.join(root, 'auth'));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await fs.rm(root, { recursive: true, force: true });
});

describe('standalone read/write and process restart acceptance', () => {
  it.each([1, 3])('delivers 55 source reads in batches of %i and resumes in a new process without rereading', async batchSize => {
    const count = 55;
    const sources = Array.from({ length: count }, (_, index) => path.join(root, `source-${index + 1}.txt`));
    await Promise.all(sources.map((file, index) => fs.writeFile(file, `VALUE:${index + 1}\n`)));
    const sessionFile = path.join(root, 'session.jsonl');
    const output = path.join(root, 'summary.json');
    let cursor = 0;
    let deliveredSummary: { rows: number; total: number } | undefined;
    let requests = 0;
    const observed: string[] = [];
    const provider: LLMProvider = {
      id: 'offline', name: 'Offline process acceptance', validateAuth: async () => true,
      async complete() { throw new Error('Auxiliary model inference is forbidden'); },
      async *stream(params: CompletionParams) {
        requests++;
        let content: Message['content'];
        if (cursor < count) {
          const start = cursor;
          cursor = Math.min(count, cursor + batchSize);
          content = sources.slice(start, cursor).map((file, index) => ({
            type: 'tool_use', id: `source-${start + index}`, name: 'read_file', input: { path: file },
          }));
        } else if (!deliveredSummary) {
          // Derive the output solely from content delivered to the provider.
          const values = results(params.messages).flatMap(block => {
            const match = !block.isError && /^VALUE:(\d+)\n$/.exec(block.content);
            return match ? [Number(match[1])] : [];
          });
          deliveredSummary = { rows: values.length, total: values.reduce((a, b) => a + b, 0) };
          content = [{ type: 'tool_use', id: 'write-summary', name: 'write_file',
            input: { path: output, content: JSON.stringify(deliveredSummary) } }];
        } else {
          expect(results(params.messages).at(-1)).toMatchObject({ toolUseId: 'write-summary' });
          expect(results(params.messages).at(-1)?.isError).not.toBe(true);
          content = [{ type: 'text', text: `DELIVERED_SUMMARY:${JSON.stringify(deliveredSummary)}` }];
        }
        yield { type: 'message_start' };
        yield { type: 'message_end', model: 'offline', usage: {}, content,
          stopReason: content.some(block => block.type === 'tool_use') ? 'tool_use' : 'end_turn' };
      },
    };
    const providers = new ProviderRegistry();
    providers.registerFactory('offline', () => provider);
    const runner = new AgentRunner({
      providers, session: new PersistentSession({ sessionFile }),
      config: createConfig({
        agent: { defaultProvider: 'offline', defaultModel: 'offline', maxRetries: 0, maxToolLoops: 70 },
        memory: { enabled: false }, evolution: { enabled: false },
      }),
      toolAllowlist: ['read_file', 'write_file'],
      afterToolExecute(tool, _input, result) {
        expect(tool).toBe(tool.name === 'read_file' ? readFileTool : writeFileTool);
        observed.push(tool.name);
        return result;
      },
    });
    const events: AgentRunEvent[] = [];
    for await (const event of runner.runStream({ message: 'Read all 55 sources and deliver their sum.' })) events.push(event);
    const done = events.findLast(event => event.type === 'done');
    expect(done?.type === 'done' && done.result.meta.error).toBeUndefined();
    expect(done?.type === 'done' && done.result.meta.terminationReason).toBeUndefined();
    expect(requests).toBe(Math.ceil(count / batchSize) + 2);
    expect(observed).toEqual([...sources.map(() => 'read_file'), 'write_file']);
    const expected = { rows: count, total: count * (count + 1) / 2 };
    expect(JSON.parse(await fs.readFile(output, 'utf8'))).toEqual(expected);
    const original = await disk(sessionFile);
    expect(results(original)).toHaveLength(count + 1);
    expect(original.length).toBeGreaterThan(batchSize === 1 ? 100 : 50);

    // A fresh Node process has no module cache or live Session from this run.
    // It reads only the persisted session; its follow-up output must come from
    // the restored model-facing final answer, with read_file unavailable.
    const helper = path.join(root, 'restart.mjs');
    const receipt = path.join(root, 'receipt.json');
    const core = path.join(repo, 'src', 'core-agent', 'src');
    const moduleUrl = (name: string) => JSON.stringify(pathToFileURL(path.join(core, name)).href);
    await fs.writeFile(helper, `
import fs from 'node:fs';
import path from 'node:path';
import { PersistentSession } from ${moduleUrl('agent/persistent-session.ts')};
import { AgentRunner } from ${moduleUrl('agent/runner.ts')};
import { createConfig } from ${moduleUrl('config/loader.ts')};
import { ProviderRegistry } from ${moduleUrl('providers/registry.ts')};
const [root, receipt] = process.argv.slice(2);
const file = path.join(root, 'session.jsonl');
const session = new PersistentSession({ sessionFile: file });
const preFollowup = fs.readFileSync(file, 'utf8').trim().split('\\n').map(JSON.parse);
const restoredResults = preFollowup.flatMap(message => message.content.filter(block => block.type === 'tool_result'));
const initialModel = session.getMessagesForModel();
const provider = {
  id: 'offline', name: 'Offline restart acceptance', validateAuth: async () => true,
  async complete() { throw new Error('Auxiliary inference forbidden'); },
  async *stream(params) {
    const previous = params.messages.flatMap(message => message.content)
      .find(block => block.type === 'text' && block.text.startsWith('DELIVERED_SUMMARY:'));
    if (!previous) throw new Error('Prior delivered final answer missing after restart');
    const summary = JSON.parse(previous.text.slice('DELIVERED_SUMMARY:'.length));
    const alreadyWritten = params.messages.some(message => message.content.some(block =>
      block.type === 'tool_result' && block.toolUseId === 'followup-write' && !block.isError));
    yield { type: 'message_start' };
    yield { type: 'message_end', model: 'offline', usage: {},
      stopReason: alreadyWritten ? 'end_turn' : 'tool_use',
      content: alreadyWritten ? [{ type: 'text', text: 'Follow-up delivered.' }] : [{
        type: 'tool_use', id: 'followup-write', name: 'write_file', input: {
          path: path.join(root, 'followup.json'), content: JSON.stringify({ ...summary, doubled: summary.total * 2 }),
        },
      }],
    };
  },
};
const providers = new ProviderRegistry();
providers.registerFactory('offline', () => provider);
const runner = new AgentRunner({ providers, session, toolAllowlist: ['write_file'],
  config: createConfig({ agent: { defaultProvider: 'offline', defaultModel: 'offline', maxRetries: 0 },
    memory: { enabled: false }, evolution: { enabled: false } }),
});
const events = [];
for await (const event of runner.runStream({ message: 'Use the delivered summary to produce a doubled total.' })) events.push(event);
const again = new PersistentSession({ sessionFile: file });
fs.writeFileSync(receipt, JSON.stringify({ initialModel, restoredResults,
  done: events.findLast(event => event.type === 'done'),
  tools: events.filter(event => event.type === 'tool_start').map(event => event.name),
  repeatedModel: again.getMessagesForModel(),
}));
`);
    const node = process.env.COGSEED_TEST_NODE;
    expect(node).toBeTruthy();
    const child = spawnSync(node!, ['--import', 'tsx', helper, root, receipt], {
      cwd: repo, encoding: 'utf8', timeout: 15_000,
      env: { ...process.env, CORE_AGENT_AUTH_DIR: path.join(root, 'auth-child') },
    });
    expect(child.error, child.stderr).toBeUndefined();
    expect(child.status, child.stderr || child.stdout).toBe(0);
    const resumed = JSON.parse(await fs.readFile(receipt, 'utf8'));
    expect(resumed.restoredResults).toEqual(results(original));
    expect(results(resumed.initialModel)).toHaveLength(0);
    expect(JSON.stringify(resumed.initialModel)).toContain('Read all 55 sources and deliver their sum.');
    expect(resumed.initialModel.flatMap((message: Message) => message.content)).toContainEqual({
      type: 'text', text: `DELIVERED_SUMMARY:${JSON.stringify(expected)}`,
    });
    expect(resumed.done.type).toBe('done');
    expect(resumed.done.result.meta.error).toBeUndefined();
    expect(resumed.done.result.meta.terminationReason).toBeUndefined();
    expect(resumed.tools).toEqual(['write_file']);
    expect(JSON.parse(await fs.readFile(path.join(root, 'followup.json'), 'utf8')))
      .toEqual({ ...expected, doubled: expected.total * 2 });
    expect(results(await disk(sessionFile))).toEqual([...results(original), expect.objectContaining({ toolUseId: 'followup-write' })]);
    expect(JSON.stringify(resumed.repeatedModel)).toContain('Follow-up delivered.');
  });
});

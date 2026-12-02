/** AC-P06/P08: exercise the production session composition with real temporary JSONL. */
import { afterEach, expect, it } from 'vitest';
import * as fs from 'node:fs/promises';
import { createRuntimeSessionRunner } from '../../../../../src/main/features/cogseed_runtime/kernel/session-runner';
import { createNativeRuntimeSession, appendNativeSessionRecord } from '../../../../../src/main/features/cogseed_runtime/kernel/session-store';
import { readPriorTranscriptCache, writePriorTranscriptCache } from '../../../../../src/main/features/cogseed_runtime/kernel/prompt-projection-store';
import { DEFAULT_RUNTIME_TOOL_POLICY } from '../../../../../src/main/features/cogseed_runtime/kernel/config';
import { cogseedRuntimeRoot } from '../../../../../src/main/paths';
import type { RuntimeKernelRequest } from '../../../../../src/main/features/cogseed_runtime/kernel/types';

const userId = 'secondary-projection-user';
const sid = 'mruntime-secondary-projection';
afterEach(async () => { await fs.rm(cogseedRuntimeRoot(userId), { recursive: true, force: true }); });

function request(id: string): RuntimeKernelRequest {
  return { userId, requestId: id, runtimeSessionId: sid, task: 'Continue.', context: [], attachments: [],
    readOnlyRoots: ['/fixture/old'], writableRoots: [], toolPolicy: { ...DEFAULT_RUNTIME_TOOL_POLICY, fileRead: 'explicit_roots' },
    capabilities: [], executionKind: 'cogseed-native', allowedSkillIds: [], skillVersionPins: [] };
}
function runner(seen: string[]) {
  return createRuntimeSessionRunner({ modelAdapter: { async *stream(input) {
    seen.push(input.message); yield { type: 'delta', text: 'Done.' }; yield { type: 'done' };
  } }, toolRunner: { catalog: [], run: async () => ({ content: 'unused' }) }, maxToolRounds: 1 });
}
async function drain(source: AsyncIterable<unknown>) { for await (const _event of source) { /* drain */ } }
async function seed() {
  await createNativeRuntimeSession(userId, sid, '2026-11-11T00:00:00.000Z');
  await appendNativeSessionRecord(userId, sid, { type: 'turn', request_id: 'req-seed', role: 'user',
    content: 'Read the file.', created_at: '2026-11-11T00:00:00.000Z' });
  await appendNativeSessionRecord(userId, sid, { type: 'turn', request_id: 'req-seed', role: 'tool',
    content: 'SCOPE_PRIVATE_SENTINEL', tool: { name: 'read_file', input: { path: '/fixture/old/private.txt' },
      result: { content: 'SCOPE_PRIVATE_SENTINEL' } }, created_at: '2026-11-11T00:00:01.000Z' });
}

it('AC-P06: corrupted frozen text is rebuilt from authoritative history', async () => {
  await seed();
  const seen: string[] = [];
  const session = runner(seen);
  await drain(session.run(request('req-first')));
  const cache = await readPriorTranscriptCache(userId, sid);
  expect(cache?.blocks.length).toBeGreaterThan(0);
  cache!.blocks[0].text = 'CORRUPTED_DERIVED_SENTINEL';
  // Keep the original digest: the consumer must detect the corrupted derivation.
  await writePriorTranscriptCache(userId, sid, cache!);
  await drain(session.run(request('req-second')));
  expect(seen[1], 'Derived cache bytes cannot override the original transcript').not.toContain('CORRUPTED_DERIVED_SENTINEL');
});

it('AC-P08: a narrowed file scope cannot reuse the old private tool-result block', async () => {
  await seed();
  const seen: string[] = [];
  const session = runner(seen);
  await drain(session.run(request('req-first')));
  expect(seen[0]).toContain('SCOPE_PRIVATE_SENTINEL');
  const narrowed = request('req-second');
  narrowed.readOnlyRoots = ['/fixture/new'];
  narrowed.toolPolicy.fileRead = 'none';
  await drain(session.run(narrowed));
  expect(seen[1], 'Scope revocation must be applied before reusing private projection bytes').not.toContain('SCOPE_PRIVATE_SENTINEL');
});

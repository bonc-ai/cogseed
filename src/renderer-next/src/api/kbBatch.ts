import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';

export type KbBatchItem = { path: string; type: 'file' | 'dir' };

const batchResult = z.object({
  path: z.string(),
  ok: z.boolean(),
  recycled: z.boolean(),
  error: z.string().optional(),
});

const batchReceipt = z.object({
  results: z.array(batchResult),
  succeeded: z.number(),
  failed: z.number(),
  skippedNested: z.number(),
  recycled: z.number(),
  reconcileError: z.string().optional(),
});

export type KbBatchReceiptItem = z.output<typeof batchResult>;
export type KbBatchReceipt = z.output<typeof batchReceipt>;

export function deleteKbEntries(input: { scope: KbLibraryScope; items: KbBatchItem[] }) {
  if (input.scope.kind === 'external') return Promise.reject(new Error('external library is read-only'));
  return invokeContract({
    channel: 'kb.batchDelete',
    result: batchReceipt,
  }, {
    scope: input.scope.kind,
    ...(input.scope.kind === 'workspace' ? { spaceId: input.scope.spaceId } : {}),
    items: input.items,
  });
}

export function renameKbEntryScoped(input: {
  scope: KbLibraryScope;
  path: string;
  nextName: string;
}) {
  const parent = input.path.split('/').slice(0, -1).join('/');
  const dst = parent ? `${parent}/${input.nextName}` : input.nextName;
  const result = z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true) }).passthrough(),
    z.object({ ok: z.literal(false), error: z.string() }).passthrough(),
  ]);
  return input.scope.kind === 'workspace'
    ? invokeContract({ channel: 'spaces.files.rename', result }, {
      spaceId: input.scope.spaceId, oldName: input.path, name: dst,
    })
    : invokeContract({ channel: 'contexts.rename', result }, { src: input.path, dst });
}

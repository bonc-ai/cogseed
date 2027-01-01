import { z } from 'zod';
import { invokeContract } from './bridge';
import type { KbLibraryScope } from './kbCommon';

const transferItem = z.object({
  source: z.string().min(1),
  destination: z.string().min(1),
  ok: z.boolean(),
  error: z.string().optional(),
  fileCount: z.number().optional(),
  bytes: z.number().optional(),
});

const transferReceipt = z.object({
  ok: z.literal(true),
  mode: z.enum(['copy', 'move']),
  results: z.array(transferItem).min(1),
  succeeded: z.number(),
  failed: z.number(),
  skippedNested: z.number(),
});

export type KbTransferItem = z.output<typeof transferItem>;
export type KbTransferReceipt = z.output<typeof transferReceipt>;
export type KbMigrationReceipt = {
  ok: true;
  results: Array<KbTransferItem & { source: string }>;
  succeeded: number;
  failed: number;
  skipped: number;
  reconcile?: unknown;
};

export type KbLibraryRef = {
  scope: 'global' | 'space';
  spaceId?: string;
};

function libraryRef(scope: KbLibraryScope): KbLibraryRef & { dir?: string } {
  if (scope.kind === 'external') throw new Error('external library is read-only');
  return scope.kind === 'workspace'
    ? { scope: 'space', spaceId: scope.spaceId!, dir: scope.dir }
    : { scope: 'global', dir: scope.dir };
}

const transferContract = {
  channel: 'library.transfer',
  result: transferReceipt,
} as const;

const webImportContract = {
  channel: 'kb.importWebUrl',
  result: z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), fileName: z.string().min(1) }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]),
} as const;

const migrationContract = {
  channel: 'kb.migrateLib',
  result: z.object({
    ok: z.literal(true),
    results: z.array(z.object({
      source: z.string(), destination: z.string(), ok: z.boolean(), error: z.string().optional(),
    }).passthrough()),
    succeeded: z.number(),
    failed: z.number(),
    skipped: z.number(),
  }).passthrough(),
} as const;

export async function importWebUrl(input: { scope: KbLibraryScope; url: string }) {
  const ref = libraryRef(input.scope);
  return invokeContract(webImportContract, {
    dir: ref.dir,
    ...(ref.scope === 'space' ? { spaceId: ref.spaceId } : {}),
    url: input.url,
  });
}

export async function transferLibraryEntries(input: {
  mode: 'copy' | 'move';
  source: KbLibraryRef;
  paths: string[];
  destination: KbLibraryRef & { dir?: string };
  confirmDuplicates?: boolean;
}) {
  return invokeContract(transferContract, {
    mode: input.mode,
    source: input.source,
    paths: input.paths,
    destination: input.destination,
    collision: input.confirmDuplicates ? 'duplicate' : 'skip',
  });
}

export async function migratePersonalLibrary(input: { from: string; to: string }) {
  return invokeContract(migrationContract, input);
}

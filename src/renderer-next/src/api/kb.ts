import { z } from 'zod';
import { IpcBridgeError, invokeContract, streamChannel } from './bridge';

type ContextNode = {
  name: string;
  path: string;
  type: 'dir' | 'file';
  bytes?: number;
  mtime?: number;
  children?: ContextNode[];
};
const nodeSchema: z.ZodType<ContextNode> = z.lazy(() => z.object({
  name: z.string(), path: z.string(), type: z.enum(['dir', 'file']),
  bytes: z.number().optional(), mtime: z.number().optional(),
  children: z.array(nodeSchema).optional(),
}).passthrough());

const treeContract = {
  channel: 'contexts.tree',
  result: z.object({ tree: z.array(nodeSchema) }).passthrough(),
} as const;

const spaceNodeSchema: z.ZodType<ContextNode, z.ZodTypeDef, unknown> = z.lazy(() => z.object({
  name: z.string(), relPath: z.string(), type: z.enum(['dir', 'file']),
  bytes: z.number().optional(), mtime: z.number().optional(),
  children: z.array(spaceNodeSchema).optional(),
}).transform(({ relPath, ...entry }) => ({ ...entry, path: relPath })));
const spaceTreeContract = {
  channel: 'spaces.files.tree',
  result: z.object({ tree: z.array(spaceNodeSchema) }),
} as const;

const statusFile = z.object({
  path: z.string(), kind: z.string().optional(), status: z.string().optional(),
  chunks: z.number().optional(), bytes: z.number().optional(), mtime: z.number().optional(),
  error: z.string().optional(),
}).passthrough();

const statusContract = {
  channel: 'kb.status',
  result: z.object({
    summary: z.object({ total: z.number(), ready: z.number(), processing: z.number(), pending: z.number(), failed: z.number() }).passthrough(),
    files: z.array(statusFile),
  }).passthrough(),
} as const;

const spaceStatusContract = { ...statusContract, channel: 'spaces.files.status' } as const;

const openContract = {
  channel: 'kb.openFile', acceptFailure: true,
  result: z.union([
    z.object({ ok: z.literal(true), kind: z.string().optional(), name: z.string(), path: z.string().optional(), spaceId: z.string().optional(),
      content: z.string().optional(), html: z.string().optional(), audio: z.boolean().optional(), relPath: z.string().optional() }).passthrough(),
    z.object({ ok: z.literal(false), error: z.string(), size: z.number().optional() }).passthrough(),
  ]),
} as const;

const kbEvent = z.object({
  relPath: z.string().optional(), spaceId: z.string().optional(), status: z.string().optional(), chunks: z.number().optional(),
  error: z.string().optional(), kind: z.string().optional(),
}).passthrough();

export type KbNode = ContextNode;
export type KbStatusFile = z.output<typeof statusFile>;
export type KbStatusSnapshot = z.output<typeof statusContract.result>;
export type KbOpenResult = z.output<typeof openContract.result>;
export type KbLiveEvent = z.output<typeof kbEvent>;

export async function readKbTree(spaceId?: string) {
  return (await (spaceId ? invokeContract(spaceTreeContract, { spaceId }) : invokeContract(treeContract, {}))).tree;
}

export async function readKbStatus(spaceId?: string) {
  return spaceId ? invokeContract(spaceStatusContract, { spaceId }) : invokeContract(statusContract, {});
}

export async function openKbFile(path: string, spaceId?: string) {
  return invokeContract(openContract, { path, asText: true, ...(spaceId ? { spaceId } : {}) });
}

export function revealKbEntry(input: { path: string; spaceId?: string }) {
  return invokeContract({ channel: 'kb.reveal', result: z.object({ ok: z.literal(true) }) }, input);
}

export function openKbExternal(path: string, spaceId?: string) {
  return invokeContract({ channel: 'kb.openExternal', result: z.object({ ok: z.literal(true) }) }, { path, spaceId });
}

export function downloadKbFile(path: string, spaceId?: string) {
  return invokeContract({ channel: 'kb.download', result: z.object({ ok: z.literal(true), canceled: z.boolean() }) }, { path, spaceId });
}

export function reprocessKbFile(path: string, spaceId?: string) {
  const result = z.object({ ok: z.literal(true) });
  return spaceId
    ? invokeContract({ channel: 'spaces.files.reprocess', result }, { spaceId, name: path })
    : invokeContract({ channel: 'kb.reprocess', result }, { path });
}

export function reconcileKbFiles(spaceId?: string) {
  const result = z.object({ result: z.object({}).passthrough() });
  return spaceId
    ? invokeContract({ channel: 'spaces.files.reconcile', result }, { spaceId })
    : invokeContract({ channel: 'kb.reconcile', result }, {});
}

export function subscribeKbEvents(onEvent: (event: KbLiveEvent) => void, onError?: () => void, spaceId?: string) {
  if (!window.cogseed?.stream) return null;
  return streamChannel(spaceId ? 'space.kb.events' : 'kb.events', spaceId ? { spaceId } : {}, (event) => {
    const row = event as { type?: string; event?: unknown };
    if (row.type === 'event' && row.event && typeof row.event === 'object') {
      const parsed = kbEvent.safeParse(row.event);
      if (!parsed.success) onError?.();
      else if (parsed.data.spaceId === spaceId) onEvent(parsed.data);
    }
  });
}

const writeResult = z.union([
  z.object({ ok: z.literal(true) }).passthrough(),
  z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() }).passthrough(),
]);

const mkdirContract = {
  channel: 'contexts.mkdir',
  result: writeResult,
} as const;
const renameContract = {
  channel: 'contexts.rename',
  result: writeResult,
} as const;
const deleteContract = {
  channel: 'contexts.delete', acceptFailure: true,
  result: z.union([
    z.object({ ok: z.literal(true), deletedPaths: z.array(z.string()) }).passthrough(),
    z.object({ ok: z.literal(false), error: z.string(), code: z.string().optional() }).passthrough(),
  ]),
} as const;
const spaceDeleteResult = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), recycled: z.boolean() }),
  z.object({ ok: z.literal(false), error: z.string() }),
]);
const importItem = z.object({
  ok: z.boolean().optional(),
  name: z.string().optional(),
  target: z.string().optional(),
  path: z.string().optional(),
  reason: z.string().optional(),
  error: z.string().optional(),
  code: z.string().optional(),
  duplicateToken: z.string().regex(/^[a-f0-9]{24}$/).optional(),
  existingPath: z.string().optional(),
}).passthrough();

const pickFilesContract = {
  channel: 'contexts.pickAndUpload',
  result: z.object({ files: z.array(importItem) }).passthrough(),
} as const;
const pickDirContract = {
  channel: 'contexts.pickAndUploadDir',
  result: z.object({
    canceled: z.boolean().optional(),
    files: z.array(importItem).optional(),
  }).passthrough(),
} as const;
const spacePickResult = z.object({
  canceled: z.boolean().optional(),
  files: z.array(z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), name: z.string(), info: z.object({ relPath: z.string().min(1) }) }),
    z.object({ ok: z.literal(false), name: z.string(), error: z.string() }),
  ]).transform((item): z.output<typeof importItem> => item.ok
    ? { ok: true, name: item.name, target: item.info.relPath }
    : item)).optional(),
});

const spacePickFilesContract = { channel: 'spaces.files.pickAndUpload', result: spacePickResult } as const;
const spacePickDirContract = { channel: 'spaces.files.pickAndUploadDir', result: spacePickResult } as const;

const duplicateImportContract = {
  channel: 'contexts.importDuplicateAnyway',
  result: z.object({ ok: z.literal(true), path: z.string(), bytes: z.number() }),
} as const;

export function importKbDuplicate(token: string) {
  return invokeContract(duplicateImportContract, { token });
}

export async function createKbDirectory(path: string, spaceId?: string) {
  return spaceId
    ? invokeContract({ ...mkdirContract, channel: 'spaces.files.mkdir' }, { spaceId, path })
    : invokeContract(mkdirContract, { path });
}
export async function renameKbEntry(src: string, dst: string, spaceId?: string) {
  return spaceId
    ? invokeContract({ ...renameContract, channel: 'spaces.files.rename' }, { spaceId, oldName: src, name: dst })
    : invokeContract(renameContract, { src, dst });
}
export async function deleteKbEntry(path: string, spaceId?: string) {
  return spaceId
    ? invokeContract({ channel: 'spaces.files.delete', result: spaceDeleteResult, acceptFailure: true }, { spaceId, name: path })
    : invokeContract(deleteContract, { path });
}
export async function pickAndImportKbFiles(targetDir: string, spaceId?: string) {
  return spaceId
    ? invokeContract(spacePickFilesContract, { spaceId, targetDir })
    : invokeContract(pickFilesContract, { targetDir });
}
export async function pickAndImportKbDirectory(targetDir: string, spaceId?: string) {
  return spaceId
    ? invokeContract(spacePickDirContract, { spaceId, targetDir })
    : invokeContract(pickDirContract, { targetDir });
}

const localDropResult = z.object({
  files: z.array(importItem),
  scannedDirs: z.number().optional(),
}).passthrough();

const spaceDropResult = z.object({
  files: z.array(z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), name: z.string(), info: z.object({ relPath: z.string().min(1) }) }).passthrough(),
    z.object({ ok: z.literal(false), name: z.string(), error: z.string().optional(), reason: z.string().optional() }).passthrough(),
  ]).transform((item): z.output<typeof importItem> => item.ok
    ? { ok: true, name: item.name, target: item.info.relPath }
    : { ok: false, name: item.name, error: item.error, reason: item.reason })),
  scannedDirs: z.number().optional(),
}).passthrough();

export async function importDroppedKbFiles(
  files: FileList | readonly File[],
  targetDir: string,
  spaceId?: string,
) {
  const bridge = window.cogseed;
  if (!bridge?.importLocalFiles) {
    throw new IpcBridgeError('Cogseed local file-import bridge unavailable; open the desktop app inside Electron with preload.');
  }
  const raw = await bridge.importLocalFiles(spaceId ? 'space' : 'contexts', files, {
    targetDir,
    ...(spaceId ? { spaceId } : {}),
  });
  if (raw && typeof raw === 'object' && 'ok' in raw && (raw as { ok?: unknown }).ok === false) {
    const message = (raw as { error?: unknown }).error;
    throw new IpcBridgeError(typeof message === 'string' && message ? message : 'cogseed.importLocalFiles rejected');
  }
  const parsed = (spaceId ? spaceDropResult : localDropResult).safeParse(raw);
  if (!parsed.success) {
    throw new IpcBridgeError('cogseed.importLocalFiles returned an invalid envelope');
  }
  return parsed.data;
}

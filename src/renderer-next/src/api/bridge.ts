import type { z } from 'zod';

declare global {
  interface Window {
    cogseed?: {
      env?: () => Promise<unknown>;
      importDroppedAttachments?: (
        cid: string,
        files: FileList | readonly File[],
        binding?: { draftCid: string; bindingToken: string; assistantId: string; spaceId: string | null },
      ) => Promise<unknown>;
      importLocalFiles?: (
        scope: 'contexts' | 'space' | 'project',
        files: FileList | readonly File[],
        opts?: { targetDir?: string; spaceId?: string; projectId?: string },
      ) => Promise<unknown>;
      invoke<T = unknown>(channel: string, payload?: unknown): Promise<T>;
      onPushEvent?: (channel: string, onEvent: (event: Record<string, unknown>) => void) => () => void;
      stream?<T = unknown>(channel: string, payload: unknown, onEvent: (event: T) => void): { promise: Promise<void>; cancel(): void };
    };
  }
}

export class IpcBridgeError extends Error {}

export async function invokeContract<T extends z.ZodTypeAny>(
  contract: { channel: string; result: T; acceptFailure?: true },
  payload: unknown,
): Promise<z.output<T>> {
  const bridge = window.cogseed;
  if (!bridge) {
    throw new IpcBridgeError('Cogseed IPC bridge unavailable; open the desktop app inside Electron with preload.');
  }
  const raw = await bridge.invoke<Record<string, unknown>>(contract.channel, payload);
  if (raw && raw.ok === false && !contract.acceptFailure) {
    const error = new IpcBridgeError(typeof raw.error === 'string' ? raw.error : `${contract.channel} rejected`);
    if (typeof raw.code === 'string' && raw.code) {
      (error as IpcBridgeError & { code?: string }).code = raw.code;
    }
    throw error;
  }
  const parsed = contract.result.safeParse(raw);
  if (!parsed.success) {
    throw new IpcBridgeError(`${contract.channel} returned an invalid envelope`);
  }
  return parsed.data;
}


export function streamChannel<T>(
  channel: string,
  payload: Record<string, unknown>,
  onEvent: (event: T) => void,
): { promise: Promise<void>; cancel(): void } {
  const bridge = window.cogseed;
  if (!bridge?.stream) throw new IpcBridgeError('Cogseed stream bridge unavailable; open the desktop app inside Electron with preload.');
  return bridge.stream<T>(channel, payload, onEvent);
}

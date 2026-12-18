import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SRC_ROOT } from '../paths';

const MAX_CHANNEL_LENGTH = 128;
const MAX_REQUEST_ID_LENGTH = 128;
const SAFE_NAME_RE = /^[A-Za-z0-9._:-]+$/;

export interface IpcSenderLike {
  getURL?: () => string;
  mainFrame?: IpcFrameLike;
}

interface IpcFrameLike {
  url: string;
  parent: IpcFrameLike | null;
}

let mainRenderer: { sender: IpcSenderLike; entry: string } | undefined;

export function bindMainRendererIpc(sender: IpcSenderLike, entry: string): void {
  mainRenderer = { sender, entry: path.resolve(entry) };
}

export interface IpcEnvelope {
  channel: string;
  payload: Record<string, unknown>;
}

function safeName(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return '';
  const name = value.trim();
  if (!name || name.length > maxLength || !SAFE_NAME_RE.test(name)) return '';
  return name;
}

function recordPayload(value: unknown): Record<string, unknown> | null {
  if (value === undefined || value === null) return {};
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** The app binds exactly one window and top-level document to privileged IPC. */
export function isTrustedIpcSender(sender: IpcSenderLike | null | undefined, frame?: IpcFrameLike | null): boolean {
  if (!sender || typeof sender.getURL !== 'function') return false;
  try {
    const entry = mainRenderer?.entry ?? path.resolve(SRC_ROOT, 'renderer-next', 'dist', 'index.html');
    const isEntry = (raw: string) => {
      const url = new URL(raw);
      return url.protocol === 'file:' && path.resolve(fileURLToPath(url)) === entry;
    };
    if (mainRenderer && (mainRenderer.sender !== sender || !frame || sender.mainFrame !== frame
      || frame.parent !== null || !isEntry(frame.url))) return false;
    return isEntry(sender.getURL());
  } catch {
    return false;
  }
}

export function parseInvokeEnvelope(value: unknown): IpcEnvelope | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as { channel?: unknown; payload?: unknown };
  const channel = safeName(request.channel, MAX_CHANNEL_LENGTH);
  const payload = recordPayload(request.payload);
  return channel && payload ? { channel, payload } : null;
}

export function parseStreamEnvelope(value: unknown): (IpcEnvelope & { requestId: string }) | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const request = value as { requestId?: unknown; channel?: unknown; payload?: unknown };
  const requestId = safeName(request.requestId, MAX_REQUEST_ID_LENGTH);
  const invoke = parseInvokeEnvelope(request);
  return requestId && invoke ? { requestId, ...invoke } : null;
}

export function parseStreamRequestId(value: unknown): string {
  return safeName(value, MAX_REQUEST_ID_LENGTH);
}

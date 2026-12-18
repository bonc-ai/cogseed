/**
 * Host-side transport seam for one Runtime worker.
 *
 * `worker-process.ts` owns process lifecycle, handshake, pending runs and
 * recovery. This module owns only the wire: writing one frame per delivery and
 * decoding incoming frames. The JSONL implementation stays the production
 * default. A local Utility Process carries the same frames over one port.
 */
import { createInterface } from 'node:readline';
import type { MessageEvent, MessagePortMain } from 'electron';

export interface RuntimeHostTransportChild {
  stdin: NodeJS.WritableStream;
  stdout: NodeJS.ReadableStream;
}

export interface RuntimeHostTransport {
  /** Write one protocol frame. */
  send(value: unknown): void;
  /** Receive frames and surface unexpected transport disconnection. */
  start(onFrame: (frame: unknown) => void, onInvalid: (line: string, error: unknown) => void, onDisconnect?: () => void): void;
  /** Stop decoding. Process ownership remains with the caller. */
  close(): void;
}

export function createMessagePortHostTransport(port: MessagePortMain): RuntimeHostTransport {
  let started = false;
  let closed = false;
  return {
    send(value) {
      if (closed) throw new Error('CogSeed Runtime MessagePort disconnected');
      port.postMessage(value);
    },
    start(onFrame, onInvalid, onDisconnect): void {
      if (started || closed) return;
      started = true;
      port.on('message', ({ data }: MessageEvent) => {
        if (closed) return;
        try { onFrame(data); }
        catch (error) { onInvalid('[MessagePort frame]', error); }
      });
      port.once('close', () => {
        if (closed) return;
        closed = true;
        onDisconnect?.();
      });
      port.start();
    },
    close(): void {
      if (closed) return;
      closed = true;
      port.close();
    },
  };
}

export function createJsonlHostTransport(child: RuntimeHostTransportChild): RuntimeHostTransport {
  const lines = createInterface({ input: child.stdout });
  let started = false;
  let closed = false;
  return {
    send(value: unknown): void {
      child.stdin.write(`${JSON.stringify(value)}\n`);
    },
    start(onFrame, onInvalid): void {
      if (started || closed) return;
      started = true;
      lines.on('line', line => {
        if (closed || !line.trim()) return;
        try {
          onFrame(JSON.parse(line));
        } catch (error) {
          onInvalid(line, error);
        }
      });
    },
    close(): void {
      if (closed) return;
      closed = true;
      lines.close();
    },
  };
}

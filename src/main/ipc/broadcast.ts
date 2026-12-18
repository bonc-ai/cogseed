import { BrowserWindow } from 'electron';

/** Send a push-event to every open renderer. Channel name must match preload's
 *  `PUSH_EVENT_PREFIXES` allow-list. Used by main-initiated status broadcasts
 *  (boot-time reconcile / sync / updater state). */
export function broadcastToRenderer(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

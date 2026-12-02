/**
 * IPC handlers for the in-app update reminder feature.
 *
 * Logical channels exposed to the renderer:
 *   - `updates.check`     → run an update check. `{ manual: true }` (settings
 *                           page) bypasses the once-per-day reminder throttle
 *                           and always reports the truth; boot-time checks use
 *                           `{ manual: false }` and decide surfacing via the
 *                           returned `reminded` flag.
 *   - `updates.getState`  → current machine-private updater state, plus the
 *                           main-computed `has_update` / `install_ready` flags
 *                           and the authoritative `download` runtime state.
 *   - `updates.dismiss`   → stop automatic reminders for a version.
 *   - `updates.download`  → download + verify the latest installer; progress
 *                           is pushed to this window on `updates:progress`.
 *   - `updates.pauseDownload` / `updates.resumeDownload` / `updates.cancelDownload`
 *                         → stop the transfer keeping the bytes on disk, continue
 *                           it with a Range request, or discard it.
 *   - `updates.open`      → open the verified installer in the OS.
 *   - `updates.install`   → hand the verified installer to the detached Windows
 *                           helper and quit (unsupported elsewhere).
 *
 * Push events (preload allow-list `updates:`): `updates:available`,
 * `updates:progress`, `updates:download` (phase changes), `updates:auto`.
 * Renderer-side status for manual checks comes back synchronously through the
 * invoke result.
 *
 * `updates.getState` also reports the post-upgrade boot-guard verdict for this
 * uid. `null` means the guard has not judged this uid — it is "unknown", never
 * "healthy", and is passed through as null rather than coerced to false.
 *
 * Phase changes are PUSHED rather than inferred by the renderer: a pane that
 * tracks "am I downloading?" locally desynchronises from main the moment a
 * second request is rejected with `already_downloading`, and then silently drops
 * every later progress push (2026-09-21 report).
 */

import * as updater from '../features/updater/client';
import * as updaterAuto from '../features/updater/auto';
import { getBootGuardVerdict } from '../features/updater/boot_guard';
import { autoInstallUnapplied, readUpdaterState } from '../features/updater/state';

/** Throttle progress pushes to the renderer (download chunks are frequent). */
const PROGRESS_PUSH_INTERVAL_MS = 200;

/**
 * 自动更新状态推送到渲染层（设置页「自动更新」行）。
 * 初始化在 app ready 之后进行（auto.ts 内部要求 app.isPackaged 才启用）。
 *
 * `userId` 决定「上次重启并安装到底成没成」这条记录的读写位置；没有活动用户
 * （启动早期失败）时传空，模块退回普通检查——宁可少一条提示，也不猜一个 uid。
 */
export function initAutoUpdateBridge(
  send: (channel: string, payload: unknown) => void,
  userId: string | null = null,
): void {
  updaterAuto.initAutoUpdate((status) => {
    try {
      send('updates:auto', status);
    } catch { /* window gone */ }
  }, undefined, { userId });
}

/**
 * 下载阶段变化推送到渲染层（`updates:download`）。渲染层不再自己记录「是否正在
 * 下载」，否则本地状态与主进程一脱节，重复点击就会把进度面永久拆掉。
 */
export function initDownloadStateBridge(send: (channel: string, payload: unknown) => void): void {
  updater.setDownloadStateListener((state) => {
    try {
      send('updates:download', state);
    } catch { /* window gone */ }
  });
}

let _lastProgressPushAt = 0;

export const invokeHandlers = {
  'updates.check': async (
    payload: { manual?: unknown } = {},
    ctx: { userId: string },
  ) => {
    const manual = payload && payload.manual === true;
    return updater.checkForUpdates(ctx.userId, { manual });
  },

  'updates.getState': async (_payload: unknown, ctx: { userId: string }) => {
    // Reconcile first: a persisted `latest_info` from an earlier session must not
    // keep the download/open buttons on screen for a version we already run.
    await updater.reconcileStaleState(ctx.userId);
    const state = readUpdaterState(ctx.userId);
    const current = updater.currentAppVersion();
    return {
      // The persisted install record holds an absolute installer path and the
      // artifact digest; the renderer only renders retry bookkeeping, so the
      // install field is PROJECTED here and never passed through raw. The
      // `downloaded` record is projected for the same reason: the renderer reads
      // only its version (`updates.open` resolves the absolute path in main), so
      // the `<uid>/local/...` path and the digest never cross the bridge.
      // Everything else keeps the persisted shape.
      state: {
        ...state,
        install: state.install
          ? { version: state.install.version, attempts: state.install.attempts }
          : undefined,
        downloaded: state.downloaded
          ? { version: state.downloaded.version }
          : undefined,
      },
      current_version: current,
      has_update: updater.isUpdateOffered(state, current),
      install_ready: updater.isInstallReady(state, current),
      download: await updater.getDownloadState(ctx.userId),
      // A Squirrel install the user approved that has NOT reached the running
      // version (ShipIt cancels silently while the app is running). Projected to
      // `{ version }`: the renderer only names the target in the notice, while
      // `from_version` / `requested_at` stay in main. `null` = nothing pending, so
      // an absent record is never rendered as "installed".
      auto_install: state.auto_install && autoInstallUnapplied(state.auto_install, current)
        ? { version: state.auto_install.version }
        : null,
      // null = the guard has not judged this uid (unknown, NOT healthy).
      boot_guard: getBootGuardVerdict(ctx.userId),
    };
  },

  'updates.dismiss': async (
    payload: { version?: unknown },
    ctx: { userId: string },
  ) => {
    const version = payload && typeof payload.version === 'string' ? payload.version.trim() : '';
    if (!version) throw new Error('version required');
    updater.dismissVersion(ctx.userId, version);
    return { ok: true, dismissed_version: version };
  },

  'updates.download': async (
    _payload: unknown,
    ctx: { userId: string; sender: { send(channel: string, payload: unknown): void } },
  ) => {
    const result = await updater.downloadUpdate(ctx.userId, {
      onProgress: (progress) => {
        const now = Date.now();
        if (now - _lastProgressPushAt < PROGRESS_PUSH_INTERVAL_MS && progress.percent < 100) return;
        _lastProgressPushAt = now;
        ctx.sender.send('updates:progress', progress);
      },
    });
    if (result.ok) {
      ctx.sender.send('updates:progress', { received: result.size, total: result.size, percent: 100 });
    }
    // Final authority after the invoke settles: the renderer adopts this instead
    // of deciding for itself whether the transfer ended badly.
    ctx.sender.send('updates:download', await updater.getDownloadState(ctx.userId));
    return result;
  },

  'updates.pauseDownload': async (
    _payload: unknown,
    ctx: { userId: string; sender: { send(channel: string, payload: unknown): void } },
  ) => {
    const result = await updater.pauseDownload(ctx.userId);
    ctx.sender.send('updates:download', await updater.getDownloadState(ctx.userId));
    return result;
  },

  'updates.resumeDownload': async (
    _payload: unknown,
    ctx: { userId: string; sender: { send(channel: string, payload: unknown): void } },
  ) => {
    const result = await updater.resumeDownload(ctx.userId, {
      onProgress: (progress) => {
        const now = Date.now();
        if (now - _lastProgressPushAt < PROGRESS_PUSH_INTERVAL_MS && progress.percent < 100) return;
        _lastProgressPushAt = now;
        ctx.sender.send('updates:progress', progress);
      },
    });
    if (result.ok) {
      ctx.sender.send('updates:progress', { received: result.size, total: result.size, percent: 100 });
    }
    ctx.sender.send('updates:download', await updater.getDownloadState(ctx.userId));
    return result;
  },

  'updates.cancelDownload': async (
    _payload: unknown,
    ctx: { userId: string; sender: { send(channel: string, payload: unknown): void } },
  ) => {
    const result = await updater.cancelDownload(ctx.userId);
    ctx.sender.send('updates:download', await updater.getDownloadState(ctx.userId));
    return result;
  },

  'updates.open': async (_payload: unknown, ctx: { userId: string }) => {
    return updater.openDownloaded(ctx.userId);
  },

  'updates.install': async (_payload: unknown, ctx: { userId: string }) => {
    return updater.installDownloaded(ctx.userId);
  },

  // ── 自动更新（Squirrel.Mac）：状态查询 / 手动检查 / 重启并安装 ──
  'updates.autoStatus': async () => {
    return { status: updaterAuto.getAutoUpdateStatus() };
  },

  'updates.autoCheck': async () => {
    return { status: updaterAuto.checkAutoUpdate() };
  },

  // 「重新下载并安装」：用户明确选择重来。先清掉未生效的安装记录再检查——记录不
  // 清，下次启动仍会被判成「装过但没成功」而继续抑制自动检查（见 auto.ts）。
  // 与 autoCheck 分开是因为它会重新下载整包，不应该被任何自动路径调用。
  'updates.autoRetry': async (_payload: unknown, ctx: { userId: string }) => {
    return { status: updaterAuto.retryAutoUpdate(ctx.userId) };
  },

  'updates.autoInstall': async (_payload: unknown, ctx: { userId: string }) => {
    // The uid is required: the pre-quit record is what the next boot judges.
    return { status: updaterAuto.installAutoUpdate(ctx.userId) };
  },
};

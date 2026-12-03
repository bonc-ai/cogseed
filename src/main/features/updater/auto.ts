/**
 * Auto-update via electron's built-in autoUpdater (Squirrel.Mac on macOS).
 *
 * "点完自己装好"：应用启动后在后台静默检查 + 下载（autoDownload），
 * 下载完成后通知渲染层展示「重启并安装」，用户点击后 quitAndInstall()
 * 完成自动替换——无需再手动打开 DMG 拖拽。
 *
 * Feed：hub 服务的 Squirrel.Mac generic JSON（{url,name,notes,pub_date}），
 * 路径 {API_BASE}/updates/feed/mac-<arch>（当前只有 mac-arm64 提供 zip）。
 *
 * 约束：
 *  - 仅在打包后的 macOS 应用可用（electron autoUpdater 需要签名与安装副本；
 *    开发模式或不支持的平台状态为 disabled，回落到 v1 手动检查/下载流程）；
 *  - 与 v1 提醒通道（updates/latest + dmg）并存：老客户端走提醒，
 *    新版本走自动更新；两条通道由平台同一发布动作驱动；
 *  - `downloaded` 只在版本真的更新时才成立（isDownloadedVersionNewer）：feed 的
 *    204 闸门依赖调用方 UA 里的版本，解析不出来就会把当前版本再发一遍，
 *    客户端不能照着提示「重启并安装」。
 */

import { app, autoUpdater } from 'electron';

import { createLogger } from '../../logger';
import { compareVersions } from '../../util/app-version-compat';
import { requireCogSeedApiBase } from '../api_base';
import {
  autoInstallUnapplied,
  clearAutoInstall,
  readUpdaterState,
  recordAutoInstall,
  writeUpdaterState,
} from './state';
import type { PendingAutoInstall } from './types';

const log = createLogger('updater-auto');

export type AutoUpdateStatus =
  | { state: 'disabled'; reason: string }
  | { state: 'idle' }
  | { state: 'checking' }
  // percent 只在平台真的上报下载进度时才有值（Windows 的 download-progress）；
  // macOS 的 Squirrel.Mac 没有该事件，此时 percent 缺省代表「进度未知」。
  | { state: 'downloading'; percent?: number }
  | { state: 'downloaded'; version: string }
  | { state: 'error'; message: string };

export type AutoUpdateListener = (status: AutoUpdateStatus) => void;

export type AutoUpdateRuntime = Readonly<{
  isPackaged: boolean;
  platform: NodeJS.Platform;
}>;

/**
 * Boot-time inputs the module cannot derive on its own.
 *
 * `userId` is the owner of the machine-private updater state that holds the
 * pending install record; `null` for "no active user yet" (the record then
 * cannot be reconciled and behaviour falls back to a plain check).
 */
export type AutoUpdateOptions = Readonly<{
  userId?: string | null;
}>;

let _status: AutoUpdateStatus = { state: 'idle' };
let _listener: AutoUpdateListener | null = null;
let _initialized = false;
/** Record reconciled at boot: an install the user approved that has not taken effect. */
let _pendingInstall: PendingAutoInstall | null = null;

function _setStatus(status: AutoUpdateStatus): void {
  _status = status;
  log.info('auto-update status', { state: status.state });
  if (_listener) {
    try {
      _listener(status);
    } catch (err) {
      log.warn('auto-update listener failed', { error: (err as Error)?.message });
    }
  }
}

export function getAutoUpdateStatus(): AutoUpdateStatus {
  return _status;
}

function _runtime(): AutoUpdateRuntime {
  return { isPackaged: app.isPackaged, platform: process.platform };
}

function _disabledStatus(runtime: AutoUpdateRuntime): AutoUpdateStatus | null {
  if (!runtime.isPackaged) return { state: 'disabled', reason: 'dev_mode' };
  if (runtime.platform !== 'darwin') {
    return { state: 'disabled', reason: 'unsupported_platform' };
  }
  return null;
}

function _feedUrl(): string {
  const base = requireCogSeedApiBase().replace(/\/+$/, '');
  return `${base}/updates/feed/mac-${process.arch}`;
}

/** 当前运行版本；pre-ready 或测试替身取不到时返回空串（判据随之失效，不误判）。 */
function _currentVersion(): string {
  try {
    const version = app?.getVersion?.();
    if (typeof version === 'string' && version.trim()) return version.trim();
  } catch { /* pre-ready */ }
  return '';
}

/**
 * 从 releaseName 里取出可比较的版本号。
 *
 * feed 的 `name` 就是发布版本（hub 侧 `projectMacFeed` 写的是 artifact.latestVersion），
 * 但这里不假设它一定是干净版本号：取不到 `x.y.z` 形状就返回空串，让调用方退回
 * 原行为，避免因为一个怪异字符串把正常更新挡掉。
 */
function _comparableVersion(value: unknown): string {
  const text = String(value ?? '').trim();
  const match = text.match(/^[vV]?(\d+(?:\.\d+){1,3})/);
  return match ? match[1] : '';
}

/**
 * 已下载的更新是否真的比当前版本新。
 *
 * 客户端装到最新版后仍然显示「重启并安装」的挡板：feed 只按 CFNetwork UA 里的版本
 * 做 204 闸门（hub 侧 `projectMacFeed` 解析不出调用方版本时无条件返回 feed），
 * 所以 Squirrel 完全可能把「已经装着的同一个版本」再下载一遍并回 update-downloaded。
 * 渲染层没有版本判据，只认 state==='downloaded' 就出按钮，于是最新版客户端上出现
 * 一个点了也没用的「重启并安装」。v1 手动通道一直有这条判据
 * （`compareVersions(info.latest_version, current) > 0`），这里补齐自动通道的同一判据。
 *
 * 任一版本号取不到时返回 true（保持原行为）：宁可在信息不足时照旧提示，也不因为
 * 一次解析失败把真实的更新藏起来。
 */
export function isDownloadedVersionNewer(downloadedVersion: unknown, currentVersion: unknown): boolean {
  const staged = _comparableVersion(downloadedVersion);
  const current = _comparableVersion(currentVersion);
  if (!staged || !current) return true;
  return compareVersions(staged, current) > 0;
}

function _wireEvents(): void {
  autoUpdater.on('checking-for-update', () => {
    log.debug('checking-for-update');
    _setStatus({ state: 'checking' });
  });

  autoUpdater.on('update-available', () => {
    // macOS（Squirrel.Mac）发现更新后即自动下载；无 download-progress 事件，
    // 状态直接进入 downloading，直到 update-downloaded。故意不带 percent：
    // 「拿不到进度」不能用 0 冒充——设置页照 0 渲染出的是一条永远不动的
    // 进度文案，和真实下载进度互相矛盾。
    log.info('update available, downloading');
    _setStatus({ state: 'downloading' });
  });

  autoUpdater.on('update-not-available', () => {
    log.debug('update not available');
    _setStatus({ state: 'idle' });
  });

  autoUpdater.on('update-downloaded', (_event, releaseNotes, releaseName) => {
    const version = String(releaseName || '').trim();
    // 客户端已经在最新版上时不允许进入 downloaded：feed 的版本闸门依赖调用方
    // UA，解析不出来就会把同一个版本再发一遍，Squirrel 于是下载并回报
    // update-downloaded，渲染层据此显示一个点了也没用的「重启并安装」。
    const current = _currentVersion();
    if (!isDownloadedVersionNewer(version, current)) {
      log.warn('downloaded update is not newer than the running version; staying idle', {
        version,
        current,
      });
      _setStatus({ state: 'idle' });
      return;
    }
    log.info('update downloaded', { version });
    _setStatus({ state: 'downloaded', version });
  });

  autoUpdater.on('error', (err) => {
    log.warn('auto-update error', { error: String((err as Error)?.message || err) });
    // 自动更新失败不打扰用户（v1 提醒通道仍是兜底）；仅在状态里呈现，供设置页展示。
    _setStatus({ state: 'error', message: String((err as Error)?.message || err) });
  });
}

/**
 * Reconcile the install recorded before the previous quit.
 *
 * Returns `true` when an approved install has still not taken effect: the
 * caller must then NOT start a new check, because Squirrel cannot reuse what it
 * already downloaded — it would silently fetch the whole artifact again (measured
 * 2026-11-02: 459 MB, 13 minutes, no progress, no failure the user can see).
 * The pane surfaces the record instead and lets the user decide; see
 * `retryAutoUpdate` for the explicit path.
 */
function _reconcilePendingInstall(options: AutoUpdateOptions): boolean {
  const userId = options.userId;
  if (!userId) return false;
  const state = readUpdaterState(userId);
  const record = state.auto_install;
  if (!record) return false;
  const current = _currentVersion();
  if (!autoInstallUnapplied(record, current)) {
    // The swap applied (or the user moved past it by other means): the record has
    // done its job and must not keep nagging on later boots.
    log.info('recorded auto install is running now; clearing the record', {
      target: record.version,
      running: current,
    });
    writeUpdaterState(userId, clearAutoInstall(state));
    return false;
  }
  _pendingInstall = record;
  log.warn('previous auto install did not take effect; not re-downloading automatically', {
    target: record.version,
    running: current,
    requestedAt: record.requested_at,
  });
  _setStatus({ state: 'idle' });
  return true;
}

/**
 * 初始化自动更新：打包后的 macOS 应用设置 feed 并静默检查；
 * 开发模式和不支持的平台返回 disabled。
 * 幂等：重复调用不会重复注册事件或触发多次检查。
 *
 * 例外：上一次「重启并安装」没有生效时**不发起检查**（见 `_reconcilePendingInstall`）。
 * 事件仍然接线，用户点「重新检查更新」后照常工作。
 */
export function initAutoUpdate(
  listener?: AutoUpdateListener,
  runtime: AutoUpdateRuntime = _runtime(),
  options: AutoUpdateOptions = {},
): AutoUpdateStatus {
  if (listener) _listener = listener;
  if (_initialized) return _status;
  _initialized = true;

  const disabled = _disabledStatus(runtime);
  if (disabled) {
    _setStatus(disabled);
    return _status;
  }

  try {
    _wireEvents();
    // Feed 必须在抑制判定之前设好：用户点「重新下载并安装」时走的是同一个
    // Squirrel 实例，没有 feed URL 的 `checkForUpdates()` 只会抛错——那样「重试」
    // 就成了一个点了没反应的按钮。
    const url = _feedUrl();
    log.info('auto-update feed', { url });
    autoUpdater.setFeedURL({ url });
    // 上一次「重启并安装」没有生效时不发起检查（见 `_reconcilePendingInstall`）：
    // 否则每次启动都会把整包重下一遍。
    if (_reconcilePendingInstall(options)) return _status;
    // 启动即静默检查；失败仅记录状态，不打扰用户。
    // macOS 上 Squirrel.Mac 发现更新后总是自动下载，安装由用户点「重启并安装」触发
    // （autoInstallOnAppQuit 为 Windows 专用属性，macOS 不适用）。
    autoUpdater.checkForUpdates();
  } catch (err) {
    log.warn('auto-update init failed', { error: (err as Error)?.message });
    _setStatus({ state: 'error', message: String((err as Error)?.message || err) });
  }
  return _status;
}

/** 未生效的安装记录（启动时判定），供设置页显示；没有则 null。 */
export function getPendingAutoInstall(): PendingAutoInstall | null {
  return _pendingInstall;
}

/** 设置页「立即检查」：手动触发一次检查（开发模式和不支持的平台为 no-op）。 */
export function checkAutoUpdate(runtime: AutoUpdateRuntime = _runtime()): AutoUpdateStatus {
  const disabled = _disabledStatus(runtime);
  if (disabled) {
    _setStatus(disabled);
    return _status;
  }
  try {
    autoUpdater.checkForUpdates();
  } catch (err) {
    _setStatus({ state: 'error', message: String((err as Error)?.message || err) });
  }
  return _status;
}

/**
 * 用户明确选择「重新下载并安装」。
 *
 * 清掉未生效的安装记录再发起检查：记录不清，下次启动仍会被判定成「装过但没成
 * 功」而继续抑制检查。Squirrel 没有断点续传，这一步必然重下整包——界面文案必须
 * 先把成本说清楚，这也是本入口只由用户点击、不在启动时自动触发的原因。
 */
export function retryAutoUpdate(
  userId?: string | null,
  runtime: AutoUpdateRuntime = _runtime(),
): AutoUpdateStatus {
  _pendingInstall = null;
  if (userId) {
    const state = readUpdaterState(userId);
    if (state.auto_install) {
      log.info('clearing unapplied auto install record on retry', {
        target: state.auto_install.version,
      });
      writeUpdaterState(userId, clearAutoInstall(state));
    }
  }
  return checkAutoUpdate(runtime);
}

/** 「重启并安装」：仅在 update-downloaded 之后调用。 */
export function installAutoUpdate(userId?: string | null, now: number = Date.now()): AutoUpdateStatus {
  if (_status.state !== 'downloaded') {
    log.warn('installAutoUpdate called without downloaded update');
    return _status;
  }
  // 必须在退出前落盘：quitAndInstall 之后没有任何代码还能写这条记录，而它正是
  // 下一次启动判断「到底装上了没有」的唯一凭据（Squirrel 的替换在离线的 ShipIt
  // 里完成，取消时也不会回传错误）。
  if (userId) {
    const state = readUpdaterState(userId);
    writeUpdaterState(userId, recordAutoInstall(state, {
      version: _status.version,
      fromVersion: _currentVersion(),
      now,
    }));
  }
  // 退出前让渲染层有机会展示（quitAndInstall 会关闭全部窗口并重启应用）。
  autoUpdater.quitAndInstall();
  return _status;
}

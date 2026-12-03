/**
 * Update-check domain types.
 *
 * The server contract is an envelope response (`code === 0`) with a `data`
 * payload — same shape as every other CogSeed business API. `data` may be
 * null/absent when the client is already on the latest version.
 */

/** Server-provided metadata for one downloadable release. */
export interface UpdateInfo {
  /** Newest published version (semver-ish; compared via util/app-version-compat). */
  latest_version: string;
  /** HTTPS URL of the installer artifact (dmg on macOS v1; zip lands in phase 2). */
  url: string;
  /** Hex sha256 digest of the installer; download is discarded when it mismatches. */
  sha256: string;
  /** Artifact size in bytes (optional; drives progress display when present). */
  size?: number;
  /** Human-readable release notes (plain text; optional). */
  notes?: string;
  /** Optional minimum app version the update requires (informational). */
  min_app_version?: string;
  /** ISO-8601 release timestamp (optional). */
  released_at?: string;
  /** Whether the update is mandatory (informational in v1; never forced). */
  mandatory?: boolean;
}

/** A completed, checksum-verified local download. */
export interface DownloadedUpdate {
  version: string;
  path: string;
  size: number;
  sha256: string;
  downloaded_at: number;
}

/**
 * Bookkeeping for a partially downloaded installer, persisted so a paused
 * download survives an app restart instead of throwing away hundreds of MB.
 *
 * `received` is the byte count that was on disk when the download stopped; the
 * resume path re-stats the `.part` file and trusts the on-disk size, so this
 * field is a hint for the UI, not the resume offset.
 */
export interface PartialDownload {
  version: string;
  /** Strong validator of the artifact as served (ETag), replayed as `If-Range`. */
  etag?: string;
  received: number;
  /** Full artifact size when the server reported it; 0 while unknown. */
  total: number;
  updated_at: number;
}

/**
 * Machine-private update state, persisted at
 * `<uid>/local/config/updater.json`. Never synced: reminder throttling and
 * skip choices are per-device behaviour, and the downloaded installer path
 * is meaningless on another machine.
 */
export interface UpdaterState {
  version: 1;
  /** Last successful check (ms epoch). */
  last_check_at?: number;
  /** Latest version we have learned about. */
  known_latest?: string;
  /** Full info of `known_latest`, kept so a download can start without a re-check. */
  latest_info?: UpdateInfo;
  /** version -> last time a reminder was surfaced (ms epoch); drives the once-per-day throttle. */
  reminded?: Record<string, number>;
  /** Version the user explicitly asked not to be reminded about. */
  dismissed_version?: string;
  /** Most recent verified download. */
  downloaded?: DownloadedUpdate;
  /** Resumable partial download, if the last attempt paused or was interrupted. */
  partial?: PartialDownload;
  /** Install approved by the user, awaiting app exit + helper hand-off. */
  install?: PendingInstall;
  /** Set by a post-upgrade boot; cleared once the app reaches a healthy window. */
  pending_boot?: PendingBoot;
  /**
   * Squirrel (macOS) install in flight, written right before `quitAndInstall()`.
   * Cleared by the first boot that runs `version` (applied) or by an explicit
   * retry — never by a healthy window, which proves nothing about the swap.
   */
  auto_install?: PendingAutoInstall;
}

/** An install the user has approved; the app exits and the helper applies it. */
export interface PendingInstall {
  version: string;
  /** The version the app was running when the user approved this install. */
  from_version: string;
  installer_path: string;
  /** sha256 re-verified right before handing the file to the OS installer. */
  sha256: string;
  requested_at: number;
  /** How many times we tried to hand this installer off. */
  attempts: number;
}

/** Boot self-check written by the new build's first launch after an upgrade. */
export interface PendingBoot {
  from_version: string;
  to_version: string;
  attempts: number;
  first_seen_at: number;
}

/**
 * A Squirrel (macOS) install the user triggered, recorded before the app quits.
 *
 * The swap itself happens out of process: `ShipIt` aborts it when any instance
 * of the app is running — the exact "点了重启并安装，应用退出去又回来，什么也没装"
 * case — and reports nothing back to the app. Reconstructing the outcome from
 * the next boot's running version is therefore the only evidence available:
 * `running >= version` means the swap applied, `running < version` means it was
 * cancelled or failed.
 */
export interface PendingAutoInstall {
  /** Version the user asked to install. */
  version: string;
  /** Version running when the install was requested. */
  from_version: string;
  requested_at: number;
}

/** Byte-level progress of a running download. */
export interface DownloadProgress {
  received: number;
  total: number;
  percent: number;
}

/** Outcome of one update check. */
export interface CheckResult {
  checked: boolean;
  has_update: boolean;
  /** True when this (automatic) check actually surfaced a reminder after throttle + skip rules. */
  reminded: boolean;
  current_version: string;
  info?: UpdateInfo;
  error?: string;
}

export type DownloadResult =
  | { ok: true; path: string; version: string; size: number; sha256: string }
  | {
    ok: false;
    error: string;
    /** User asked to pause: the `.part` file is kept for a later resume. */
    paused?: boolean;
    /** User asked to cancel: the `.part` file was discarded. */
    canceled?: boolean;
    /** True when a later `resume` can continue from `received` instead of restarting. */
    resumable?: boolean;
    received?: number;
    total?: number;
  };

/**
 * Download runtime state owned by main and rendered by the settings pane.
 *
 * The renderer must never infer this from its own click bookkeeping: the
 * 2026-09-21 report ("clicking download twice makes the progress bar vanish")
 * came from exactly that — a second click hit `already_downloading`, the
 * renderer treated it as a failure, and every later progress push was dropped
 * because its local "downloading" flag had been cleared.
 */
export type DownloadPhase = 'idle' | 'downloading' | 'paused' | 'verifying' | 'failed';

export interface DownloadRuntimeState {
  phase: DownloadPhase;
  version?: string;
  received: number;
  total: number;
  percent: number;
  /** `failed` only: last error (user-facing copy is resolved in the renderer). */
  error?: string;
  /** `failed` only: whether `resume` can continue from `received`. */
  resumable?: boolean;
}

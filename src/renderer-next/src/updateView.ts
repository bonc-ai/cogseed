export interface UpdateBootGuardView {
  unstable?: boolean;
  installMissed?: boolean;
}

export interface UpdateNotice {
  key: string;
  vars?: Record<string, string>;
  blocking: boolean;
  hidesInstallAction: boolean;
  action?: 'auto_retry';
}

/**
 * The one notice the About page should show. Priority mirrors the classic
 * updater: an in-flight install, then a Squirrel install that did not take
 * effect, then the boot-guard verdict. An absent boot guard is unknown, never
 * healthy, so it produces no notice.
 */
export function updateNoticeFor(input: {
  installing?: boolean;
  autoInstall?: { version?: string | null } | null;
  bootGuard?: UpdateBootGuardView | null;
  install?: { version?: string | null } | null;
}): UpdateNotice | null {
  if (input.installing) {
    return { key: 'updates.install.in_progress', blocking: false, hidesInstallAction: false };
  }
  const autoVersion = input.autoInstall?.version;
  if (autoVersion) {
    return {
      key: 'updates.auto_install_pending',
      vars: { version: String(autoVersion) },
      blocking: false,
      hidesInstallAction: false,
      action: 'auto_retry',
    };
  }
  const guard = input.bootGuard;
  if (guard?.unstable === true) {
    return {
      key: 'updates.boot_guard.unstable',
      blocking: true,
      hidesInstallAction: true,
    };
  }
  if (guard?.installMissed === true) {
    const version = input.install?.version ? String(input.install.version) : '';
    return version
      ? {
        key: 'updates.boot_guard.install_missed',
        vars: { version },
        blocking: false,
        hidesInstallAction: false,
      }
      : {
        key: 'updates.boot_guard.install_missed_unknown',
        blocking: false,
        hidesInstallAction: false,
      };
  }
  return null;
}

export type AutoUpdateView =
  | { kind: 'idle' }
  | { kind: 'disabled' }
  | {
    kind: 'status';
    key: string;
    vars: Record<string, string>;
    tone: 'normal' | 'error';
    downloadedVersion?: string;
  };

/** Map the main-owned auto-update state to rendering facts; never invent progress. */
export function autoUpdateView(
  status: { state?: string; version?: string; percent?: number; message?: string } | null | undefined,
): AutoUpdateView {
  if (!status || !status.state) return { kind: 'idle' };
  if (status.state === 'disabled') return { kind: 'disabled' };
  if (status.state === 'downloading') {
    const percent = Math.round(Number(status.percent));
    const tracked = Number.isFinite(percent) && percent > 0;
    return {
      kind: 'status',
      key: tracked
        ? 'settings.updates.auto.downloading'
        : 'settings.updates.auto.downloading_indeterminate',
      vars: tracked ? { percent: String(Math.min(100, percent)) } : {},
      tone: 'normal',
    };
  }
  const keyFor: Record<string, string> = {
    idle: 'settings.updates.auto.up_to_date',
    checking: 'settings.updates.auto.checking',
    downloaded: 'settings.updates.auto.downloaded',
    error: 'settings.updates.auto.error',
  };
  const key = keyFor[status.state];
  if (!key) return { kind: 'idle' };
  return {
    kind: 'status',
    key,
    vars: { version: status.version || '', message: status.message || '' },
    tone: status.state === 'error' ? 'error' : 'normal',
    ...(status.state === 'downloaded' && status.version
      ? { downloadedVersion: status.version } : {}),
  };
}

/** While auto-update is checking/downloading/ready it owns the update controls. */
export function autoUpdateAuthoritative(
  status: { state?: string } | null | undefined,
): boolean {
  return status?.state === 'checking' || status?.state === 'downloading' || status?.state === 'downloaded';
}

export function updateErrorText(t: (key: string, fallback?: string) => string, raw: unknown): string {
  const message = String(raw || '');
  if (message.includes('no_update_info')) return t('settings.updates.errors.no_update_info', 'No update information available yet. Check for updates first');
  if (message.includes('verify_failed')) return t('settings.updates.errors.verify_failed', 'Download verification failed; try again');
  if (message.includes('already_downloading')) return t('settings.updates.errors.already_downloading', 'A download is already in progress');
  if (message.includes('file_missing')) return t('settings.updates.errors.file_missing', 'Installer file is missing; download again');
  if (message.includes('insecure_url')) return t('settings.updates.errors.insecure_url', 'Update URL is insecure; HTTPS is required');
  if (message.includes('bad_url')) return t('settings.updates.errors.bad_url', 'Update URL is invalid');
  return message;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { installPackage, listPackages, packageAction, pickInstallDirectory, type PackageUiRow } from '../api/packages';
import { useI18n } from '../i18n';
import { Icon } from './Icon';
import { PluginConfigPanel } from './PluginConfigPanel';
import { PluginIframeHost } from './PluginIframeHost';
import { SharedButton } from './SharedFormControls';
import { loadEduSeedBot, prepareEduSeedClient } from '../api/eduseedBot';
import { loadEduCapabilities, type EduCapabilitiesResult } from '../api/eduAccount';
import { startPluginAuth } from '../api/pluginUi';
import {
  buildEduConnectionModel, eduCapabilityIcon, eduStatusLabelKey, eduStatusTone,
} from '../eduSeedConnection';
import { EDUSEED_PACKAGE, type EduSeedStatus } from '../../../shared/eduseed-bot-contract';
import { useModal } from './Modal';


type LoadState = 'loading' | 'ready' | 'error';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function eduCapabilitiesFailure(cause: unknown): EduCapabilitiesResult {
  const code = (cause as { code?: unknown } | null)?.code;
  return { ok: false, code: typeof code === 'string' ? code : 'IPC_FAILED', error: errorText(cause) };
}

function localizeDescription(manifest: PackageUiRow['manifest'], lang?: string): string {
  const description = manifest?.description;
  if (!description) return '';
  const preferEnglish = Boolean(lang && lang.toLowerCase().startsWith('en'));
  return preferEnglish
    ? (description.en || description.zh || '')
    : (description.zh || description.en || '');
}

const SKILL_META: Record<string, { labelKey: string; icon: string }> = {
  'eduseed-student-submit': { labelKey: 'plugins.skill.eduseed-student-submit', icon: 'upload' },
  'eduseed-student-review': { labelKey: 'plugins.skill.eduseed-student-review', icon: 'check-circle' },
  'eduseed-student-aar': { labelKey: 'plugins.skill.eduseed-student-aar', icon: 'book-open' },
  'eduseed-teacher-publish': { labelKey: 'plugins.skill.eduseed-teacher-publish', icon: 'send' },
  'eduseed-class-read': { labelKey: 'plugins.skill.eduseed-class-read', icon: 'eye' },
  'eduseed-class-manage': { labelKey: 'plugins.skill.eduseed-class-manage', icon: 'settings' },
  'eduseed-admin-overview': { labelKey: 'plugins.skill.eduseed-admin-overview', icon: 'layout-grid' },
  'eduseed-platform-overview': { labelKey: 'plugins.skill.eduseed-platform-overview', icon: 'cloud' },
};

function localizeName(manifest: PackageUiRow['manifest'], lang?: string): string {
  const name = manifest?.name;
  if (!name) return '';
  const preferEnglish = Boolean(lang && lang.toLowerCase().startsWith('en'));
  return preferEnglish ? (name.en || name.zh || '') : (name.zh || name.en || '');
}

function skillIcon(skill: string): string {
  return SKILL_META[skill]?.icon || 'puzzle';
}

function formatUpdatedAt(value: string, lang?: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(lang && lang.toLowerCase().startsWith('en') ? 'en-US' : 'zh-CN', {
      year: 'numeric', month: '2-digit', day: '2-digit',
    }).format(date);
  } catch {
    return value;
  }
}

export function PluginManager({ t, lang, initialPackage, onOpenEducation, onEducationSignIn }: {
  t: ReturnType<typeof useI18n>['t']; lang?: string; initialPackage?: string; onOpenEducation?: (id: string) => void;
  onEducationSignIn?: () => Promise<void>;
}) {
  const [packages, setPackages] = useState<PackageUiRow[]>([]);
  const [state, setState] = useState<LoadState>('loading');
  const [eduStatus, setEduStatus] = useState<EduSeedStatus | null>(null);
  const [eduCapabilities, setEduCapabilities] = useState<EduCapabilitiesResult | null>(null);
  const [eduCapsOpen, setEduCapsOpen] = useState(false);
  const [eduCardBusy, setEduCardBusy] = useState<'connect' | 'login' | null>(null);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<string | null>(initialPackage ?? null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionError, setActionError] = useState('');
  const [confirmRemove, setConfirmRemove] = useState<PackageUiRow | null>(null);
  const [installOpen, setInstallOpen] = useState(false);
  const [installSource, setInstallSource] = useState('');
  const [installName, setInstallName] = useState('');
  const [installError, setInstallError] = useState('');
  const [installSuccess, setInstallSuccess] = useState('');
  const [picking, setPicking] = useState(false);
  const [pickingError, setPickingError] = useState('');
  const request = useRef(0);
  const accountGeneration = useRef(0);
  const activeAction = useRef<string | null>(null);
  const activePicker = useRef<symbol | null>(null);
  const removeDialog = useRef<HTMLDivElement>(null);
  const installDialog = useRef<HTMLDivElement>(null);

  const load = useCallback(async (showLoading = true) => {
    const current = ++request.current;
    const generation = accountGeneration.current;
    if (showLoading) setState('loading');
    setError('');
    try {
      const rows = await listPackages();
      if (current !== request.current || generation !== accountGeneration.current) return;
      let nextEduStatus: EduSeedStatus | null = null;
      let nextEduCapabilities: EduCapabilitiesResult | null = null;
      if (rows.some((row) => row.name === EDUSEED_PACKAGE)) {
        const [statusResult, capabilitiesResult] = await Promise.allSettled([
          loadEduSeedBot(),
          loadEduCapabilities(),
        ]);
        if (current !== request.current || generation !== accountGeneration.current) return;
        nextEduStatus = statusResult.status === 'fulfilled' ? statusResult.value : null;
        nextEduCapabilities = capabilitiesResult.status === 'fulfilled'
          ? capabilitiesResult.value
          : eduCapabilitiesFailure(capabilitiesResult.reason);
      }
      setPackages(rows);
      setEduStatus(nextEduStatus);
      setEduCapabilities(nextEduCapabilities);
      setEduCapsOpen(false);
      setEduCardBusy(null);
      setSelected((name) => name && rows.some((row) => row.name === name) ? name : null);
      setState('ready');
    } catch (cause) {
      if (current !== request.current || generation !== accountGeneration.current) return;
      setPackages([]);
      setEduStatus(null);
      setEduCapabilities(null);
      setError(errorText(cause));
      setState('error');
    }
  }, []);

  useEffect(() => {
    void load();
    return () => { request.current += 1; accountGeneration.current += 1; };
  }, [load]);

  const refreshEduState = useCallback(async () => {
    const generation = accountGeneration.current;
    if (!packages.some((row) => row.name === EDUSEED_PACKAGE)) {
      setEduStatus(null);
      setEduCapabilities(null);
      return;
    }
    const [statusResult, capabilitiesResult] = await Promise.allSettled([
      loadEduSeedBot(),
      loadEduCapabilities(),
    ]);
    if (generation !== accountGeneration.current) return;
    if (statusResult.status === 'fulfilled') setEduStatus(statusResult.value);
    setEduCapabilities(capabilitiesResult.status === 'fulfilled'
      ? capabilitiesResult.value
      : eduCapabilitiesFailure(capabilitiesResult.reason));
  }, [packages]);

  useEffect(() => {
    const cogseed = window.cogseed as (typeof window.cogseed & {
      onPushEvent?: (channel: string, callback: (event: { name?: string; result?: string }) => void) => (() => void) | void;
    }) | undefined;
    const offAuth = cogseed?.onPushEvent?.('packages:auth-changed', (change) => {
      if (!change?.name || change.name === EDUSEED_PACKAGE) void refreshEduState();
    });
    const offBot = cogseed?.onPushEvent?.('packages:eduseed-bot-changed', () => void refreshEduState());
    const offHubLogin = cogseed?.onPushEvent?.('hub-account:login-result', () => void refreshEduState());
    return () => { offAuth?.(); offBot?.(); offHubLogin?.(); };
  }, [refreshEduState]);

  useEffect(() => {
    const invalidate = () => {
      accountGeneration.current += 1;
      request.current += 1;
      setPackages([]);
      setEduStatus(null);
      setEduCapabilities(null);
      setEduCapsOpen(false);
      setEduCardBusy(null);
      setSelected(null);
      setBusy(null);
      activeAction.current = null;
      setActionError('');
      setConfirmRemove(null);
      setInstallOpen(false);
      setInstallError('');
      setInstallSuccess('');
      activePicker.current = null;
      setPicking(false);
      setPickingError('');
      void load();
    };
    const cogseed = window.cogseed as (typeof window.cogseed & {
      onPushEvent?: (channel: string, callback: () => void) => (() => void) | void;
    }) | undefined;
    const cleanups = [
      cogseed?.onPushEvent?.('hub-account:state-changed', invalidate),
    ].filter((value): value is () => void => typeof value === 'function');
    return () => { for (const cleanup of cleanups) cleanup(); };
  }, [load]);

  useModal(Boolean(confirmRemove), removeDialog, '[data-plugin-remove-cancel]', () => {
    if (!activeAction.current) setConfirmRemove(null);
  });

  const closeInstall = useCallback(() => {
    activePicker.current = null;
    setPicking(false);
    setInstallOpen(false);
  }, []);

  useModal(Boolean(installOpen), installDialog, '[data-plugin-install-cancel]', () => {
    if (!activeAction.current) closeInstall();
  });

  const canInstall = state === 'ready' && !busy;
  const openInstall = useCallback(() => {
    if (!canInstall || activeAction.current) return;
    setInstallSource('');
    setInstallName('');
    setInstallError('');
    setPickingError('');
    setInstallOpen(true);
  }, [canInstall]);

  const pickDirectory = useCallback(async () => {
    if (activePicker.current || activeAction.current) return;
    const generation = accountGeneration.current;
    const picker = Symbol();
    activePicker.current = picker;
    const isCurrent = () => generation === accountGeneration.current && activePicker.current === picker;
    setPicking(true);
    setPickingError('');
    try {
      const result = await pickInstallDirectory(t('plugins.install_pick_dir', '选择本地目录…'));
      if (!isCurrent()) return;
      if (!result.cancelled && result.path) setInstallSource(result.path);
    } catch (cause) {
      if (isCurrent()) setPickingError(errorText(cause));
    } finally {
      if (isCurrent()) {
        activePicker.current = null;
        setPicking(false);
      }
    }
  }, [t]);

  const validateInstall = useCallback((source: string, name: string): string | null => {
    if (!source || !name) return t('plugins.install_invalid', '请填写来源与插件名');
    if (source.length > 2000 || /[\u0000-\u001f\u007f]/.test(source) || source.startsWith('-')) {
      return t('plugins.install_source_invalid', '来源必须是已存在的绝对本地目录或 http(s) Git URL。');
    }
    const url = /^https?:\/\/\S+$/i.test(source);
    const local = source.startsWith('/') || /^[A-Za-z]:[\\/]/.test(source) || source.startsWith('\\\\');
    if (!url && !local) return t('plugins.install_source_invalid', '来源必须是已存在的绝对本地目录或 http(s) Git URL。');
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(name) || name.includes('..')) {
      return t('plugins.install_name_invalid', '包名必须以字母或数字开头，只允许英文、数字、点、下划线和连字符。');
    }
    return null;
  }, [t]);

  const submitInstall = useCallback(async () => {
    if (activeAction.current || activePicker.current) return;
    const source = installSource.trim();
    const name = installName.trim();
    const invalid = validateInstall(source, name);
    if (invalid) {
      setInstallError(invalid);
      return;
    }
    const generation = accountGeneration.current;
    const token = `install:${name}`;
    activeAction.current = token;
    setBusy(token);
    setInstallError('');
    setInstallSuccess('');
    try {
      await installPackage(source, name);
      if (generation !== accountGeneration.current) return;
      // Never trust the command receipt alone: the installed package must be
      // visible through the owning list before the UI calls it installed.
      request.current += 1;
      const rows = await listPackages();
      if (generation !== accountGeneration.current) return;
      if (!rows.some((row) => row.name === name)) {
        throw new Error(t('plugins.install_unverified', '安装命令返回成功，但 packages.list 未确认该包，未显示为已安装。'));
      }
      setPackages(rows);
      setSelected(null);
      setState('ready');
      setInstallOpen(false);
      setInstallSuccess(name);
      if (name === EDUSEED_PACKAGE) {
        try {
          const next = await loadEduSeedBot();
          if (generation === accountGeneration.current) setEduStatus(next);
        } catch {
          // Keep the last known status; refresh will retry it.
        }
      }
    } catch (cause) {
      if (generation === accountGeneration.current) setInstallError(errorText(cause));
    } finally {
      if (generation === accountGeneration.current) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [installName, installSource, t, validateInstall]);

  const selectedRow = packages.find((row) => row.name === selected) ?? null;

  async function installEduSeed() {
    if (activeAction.current) return;
    const account = accountGeneration.current;
    activeAction.current = EDUSEED_PACKAGE;
    setBusy(EDUSEED_PACKAGE);
    setActionError('');
    try {
      const status = await prepareEduSeedClient();
      if (account !== accountGeneration.current) return;
      if (!status.installed) throw new Error(t('eduseed.bot.installFailed', '未能安装 EduSeed 课程客户端，请重试。'));
      setSelected(null);
      await load(false);
    } catch (cause) {
      if (account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (account === accountGeneration.current) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }

  const runAction = useCallback(async (row: PackageUiRow, command: 'enable' | 'disable' | 'remove') => {
    if (activeAction.current) return;
    const generation = accountGeneration.current;
    const token = `${row.name}:${command}`;
    activeAction.current = token;
    setBusy(token);
    setActionError('');
    try {
      await packageAction(command, row.name);
      if (generation !== accountGeneration.current) return;
      if (command === 'remove') {
        setInstallSuccess(previous => previous === row.name ? '' : previous);
        setSelected(null);
        setConfirmRemove(null);
      }
      await load(false);
    } catch (cause) {
      if (generation === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (generation === accountGeneration.current) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [load]);

  const eduRow = packages.find((row) => row.name === EDUSEED_PACKAGE) ?? null;
  const otherRows = packages.filter((row) => row.name !== EDUSEED_PACKAGE);
  const eduInstalled = Boolean(eduRow);
  const eduEnabled = eduRow?.enabled === true;
  const eduModel = buildEduConnectionModel(null, eduCapabilities, eduStatus);
  const eduStatusLabel = t(eduStatusLabelKey(eduModel.status));
  const eduStatusToneClass = eduStatusTone(eduModel.status);
  const eduRoleLabel = (role: string) => (role ? t(`eduseed.bot.role.${role}`, role) : '');
  const eduCardIdentityText = eduModel.identities.length
    ? eduModel.identities.map((identity) => `${identity.name || identity.login_id}（${eduRoleLabel(identity.role)}）`).join('、')
    : (eduModel.account?.display_name || '');
  const eduCardOrg = eduModel.identities.find((identity) => identity.org_id)?.org_id || '';
  const eduCardIdentityLine = eduModel.status === 'connected' && eduModel.account
    ? `${eduCardIdentityText}${eduCardOrg ? ` · ${eduCardOrg}` : ''}`
    : '';
  const eduBot = eduStatus?.bot && eduStatus.bot.state !== 'recycled' ? eduStatus.bot : null;
  const eduBotReady = eduBot?.state === 'ready';
  const eduOpenId = eduBotReady ? (eduBot?.id ?? null) : null;
  const eduBotLine = eduBot ? t('eduseed.lifecycle.currentBot', '教育 BOT：{name}', { name: eduBot.name }) : '';
  const eduCapabilitiesError = !eduModel.capabilitiesAvailable ? eduModel.capabilitiesError : '';
  const eduCardDescription = !eduInstalled
    ? t('eduseed.lifecycle.installHint', '安装并授权后，可创建用于课程任务的教育助手。')
    : eduCapabilitiesError && eduModel.status !== 'connected'
      ? eduCapabilitiesError
      : eduModel.linked && !eduModel.grantAuthorized
        ? t('plugins.edu_card_needs_reauth', '教育身份已绑定，但本机授权已失效；重新授权即可恢复。')
        : !eduModel.linked
          ? t('plugins.edu_card_disconnected', '连接一次，教学与班级能力共用一份授权。')
          : '';
  const eduNeedsHubLogin = eduModel.hubSignedIn === false || eduModel.capabilitiesCode === 'AUTH_REQUIRED';
  const eduCaps = eduModel.capabilities;
  const eduShowCapToggle = eduModel.status === 'connected' && eduCaps.length > 0;
  const eduCapList = eduCapsOpen && eduCaps.length > 0 ? (
    <div className="edu-cap-list">
      {eduCaps.map((capability) => (
        <div className="edu-cap-row" key={capability.capability_id} data-edu-capability={capability.capability_id}>
          <span className="edu-cap-icon"><Icon name={eduCapabilityIcon(capability.capability_id)} /></span>
          <span className="edu-cap-title">{capability.title || capability.capability_id}</span>
          <span className={`edu-cap-risk${capability.risk === 'write' ? ' is-write' : ''}`}>
            {capability.risk === 'write' ? t('plugins.edu_risk_write', '需确认') : t('plugins.edu_risk_read', '只读')}
          </span>
        </div>
      ))}
    </div>
  ) : null;
  const showDetail = state === 'ready' && selectedRow !== null;
  const selectedDescription = selectedRow ? localizeDescription(selectedRow.manifest, lang) : '';
  const selectedSkills = selectedRow?.skills ?? [];
  const selectedCommands = selectedRow?.manifest?.ui?.commands ?? [];
  const selectedVersion = selectedRow?.manifest?.version || '';
  const selectedKind = selectedRow ? t(`plugins.kind_${selectedRow.kind}`, selectedRow.kind) : '';
  const selectedRoles = selectedRow?.manifest?.audience_roles ?? [];
  const selectedLifecycle = selectedRow?.manifest?.lifecycle;
  const selectedCanDisable = selectedLifecycle?.disableable !== false;
  const selectedCanRemove = selectedLifecycle?.removable !== false;

  const selectedName = selectedRow
    ? (localizeName(selectedRow.manifest, lang) || selectedRow.display_name || selectedRow.name)
    : '';
  const selectedInfoRows: Array<{ icon: string; label: string; value: string }> = selectedRow ? [
    { icon: 'tag', label: t('plugins.detail_version', '版本'), value: selectedVersion || t('plugins.version_unknown', '未记录') },
    { icon: 'box', label: t('plugins.detail_kind', '类型'), value: selectedKind },
    ...(selectedRow.repo_url ? [{ icon: 'link', label: t('plugins.detail_repo', '来源'), value: selectedRow.repo_url }] : []),
    ...(selectedRow.commit ? [{ icon: 'git-branch', label: t('plugins.detail_commit', '提交'), value: selectedRow.commit }] : []),
    { icon: 'clock', label: t('plugins.detail_updated', '更新时间'), value: selectedRow.updated_at ? formatUpdatedAt(selectedRow.updated_at, lang) : '—' },
    ...(selectedRoles.length > 0 ? [{ icon: 'users', label: t('plugins.detail_roles', '面向角色'), value: selectedRoles.map((role) => t(`plugins.config_role_${role}`, role)).join(' / ') }] : []),
  ] : [];

  function skillLabel(skill: string): string {
    const meta = SKILL_META[skill];
    return meta ? t(meta.labelKey, skill) : skill;
  }

  function openDetail(name: string) {
    setInstallSuccess('');
    setActionError('');
    setSelected(name);
  }

  const connectEduSeed = useCallback(async () => {
    if (activeAction.current || !eduEnabled) return;
    const account = accountGeneration.current;
    activeAction.current = 'edu:connect';
    setEduCardBusy('connect');
    setActionError('');
    try {
      await startPluginAuth(EDUSEED_PACKAGE);
    } catch (cause) {
      if (account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (account === accountGeneration.current) {
        activeAction.current = null;
        setEduCardBusy(null);
      }
    }
  }, [eduEnabled]);

  const signInEduHub = useCallback(async () => {
    if (!onEducationSignIn || activeAction.current) return;
    const account = accountGeneration.current;
    activeAction.current = 'edu:hub-login';
    setEduCardBusy('login');
    setActionError('');
    try {
      await onEducationSignIn();
    } catch (cause) {
      if (account === accountGeneration.current) setActionError(errorText(cause));
    } finally {
      if (account === accountGeneration.current) {
        activeAction.current = null;
        setEduCardBusy(null);
      }
    }
  }, [onEducationSignIn]);

  const actionErrorCard = actionError ? (
    <div className="state-card plugin-error" role="alert">
      <Icon name="x-circle" />
      <div><strong>{t('plugins.action_failed', '操作失败')}</strong><p>{actionError}</p></div>
    </div>
  ) : null;
  const installSuccessCard = !showDetail && installSuccess ? (
    <div className="state-card plugin-success" role="status" data-plugin-install-success>
      <Icon name="check-circle" />
      <div><strong>{t('plugins.install_success', '插件 {name} 已安装并确认存在。', { name: installSuccess })}</strong></div>
    </div>
  ) : null;

  const eduCardBody = (
    <>
      <span className="plugin-card-icon"><Icon name="book-open" /></span>
      <span className="plugin-card-body">
        <span className="plugin-card-title-row">
          <span className="plugin-card-name">
            {localizeName(eduRow?.manifest, lang) || eduRow?.display_name || t('plugins.edu_card_name', 'EduSeed 课程客户端')}
          </span>
          {eduRow ? (
            <span className={`ui-status-pill${eduStatusToneClass ? ` ui-status-pill--${eduStatusToneClass}` : ''}`}
              role="status" data-edu-status>{eduStatusLabel}</span>
          ) : (
            <span className="plugin-status">{t('plugins.not_installed', '未安装')}</span>
          )}
          {eduRow && !eduEnabled && <span className="plugin-status">{t('plugins.disabled', '已停用')}</span>}
        </span>
        {eduCardDescription && (
          <span className={`edu-card-desc${eduCapabilitiesError && eduModel.status !== 'connected' ? ' is-error' : ''}`}>
            {eduCardDescription}
          </span>
        )}
        {eduInstalled && eduCardIdentityLine && (
          <span className="edu-identity-line">{eduCardIdentityLine}</span>
        )}
        {eduCapList}
      </span>
    </>
  );

  const eduCardActions = !eduInstalled ? (
    <SharedButton role="primary" size="sm"
      label={busy === EDUSEED_PACKAGE ? t('plugins.busy', '处理中…') : t('eduseed.bot.install', '安装 EduSeed')}
      disabled={Boolean(busy)} attrs={{ 'data-eduseed-install': '' }} onClick={() => void installEduSeed()} />
  ) : eduModel.status === 'connected' ? (
    <>
      {eduShowCapToggle && (
        <SharedButton role="secondary" size="sm"
          label={eduCapsOpen ? t('plugins.edu_collapse', '收起能力') : t('plugins.edu_view_caps', '查看能力（{count}）', { count: eduCaps.length })}
          attrs={{ 'data-edu-caps-toggle': '' }} onClick={() => setEduCapsOpen((open) => !open)} />
      )}
      <SharedButton role="secondary" size="sm" label={t('plugins.edu_manage', '管理')}
        attrs={{ 'data-eduseed-manage': '' }} onClick={() => openDetail(EDUSEED_PACKAGE)} />
    </>
  ) : eduModel.status === 'needs_reauth' ? (
    <>
      <SharedButton role="primary" size="sm" label={t('plugins.edu_reauth_start', '重新授权（浏览器确认一次）')}
        disabled={Boolean(eduCardBusy) || !eduEnabled}
        attrs={{ 'data-eduseed-card-connect': '' }} onClick={() => void connectEduSeed()} />
      <SharedButton role="secondary" size="sm" label={t('plugins.edu_manage', '管理')}
        attrs={{ 'data-eduseed-manage': '' }} onClick={() => openDetail(EDUSEED_PACKAGE)} />
    </>
  ) : eduModel.status === 'ineligible' || eduModel.status === 'conflict' || eduModel.status === 'disabled' ? (
    <SharedButton role="secondary" size="sm" label={t('plugins.edu_manage', '管理')}
      attrs={{ 'data-eduseed-manage': '' }} onClick={() => openDetail(EDUSEED_PACKAGE)} />
  ) : !eduModel.capabilitiesAvailable && eduModel.capabilitiesError ? (
    eduNeedsHubLogin && onEducationSignIn ? (
      <SharedButton role="primary" size="sm" label={t('plugins.edu_login_hub', '登录 CogSeed 账号')}
        disabled={Boolean(eduCardBusy)} attrs={{ 'data-eduseed-card-login': '' }} onClick={() => void signInEduHub()} />
    ) : (
      <SharedButton role="secondary" size="sm" label={t('plugins.edu_retry', '重试')}
        disabled={Boolean(eduCardBusy)} attrs={{ 'data-eduseed-card-retry': '' }} onClick={() => void load(false)} />
    )
  ) : eduNeedsHubLogin && onEducationSignIn ? (
    <SharedButton role="primary" size="sm" label={t('plugins.edu_login_hub', '登录 CogSeed 账号')}
      disabled={Boolean(eduCardBusy)} attrs={{ 'data-eduseed-card-login': '' }} onClick={() => void signInEduHub()} />
  ) : (
    <SharedButton role="primary" size="sm"
      label={eduCardBusy === 'connect' ? t('plugins.busy', '处理中…')
        : eduModel.status === 'pending' ? t('plugins.edu_resume', '去浏览器完成确认')
          : eduModel.status === 'legacy' ? t('plugins.edu_migrate', '迁移到联合授权')
            : t('plugins.edu_connect', '连接教育平台')}
      disabled={Boolean(eduCardBusy) || !eduEnabled}
      attrs={{ 'data-eduseed-card-connect': '' }} onClick={() => void connectEduSeed()} />
  );

  const eduBotRow = eduInstalled && eduBotLine ? (
    <div className="edu-bot-row">
      <span className="edu-bot-label">{eduBotLine}</span>
      {eduEnabled && eduOpenId && onOpenEducation && (
        <SharedButton role="ghost" size="sm" label={t('eduseed.lifecycle.openShort', '打开')}
          attrs={{ 'data-eduseed-open-bot': '' }}
          onClick={() => { if (eduOpenId) onOpenEducation(eduOpenId); }} />
      )}
    </div>
  ) : null;

  return (
    <section className="plugin-page"
      aria-labelledby={showDetail ? 'plugin-detail-title' : 'plugin-page-title'}>
      {!showDetail && (
        <header className="plugin-header">
          <div>
            <p className="eyebrow">{t('rail.connections', '连接与技能')}</p>
            <h2 id="plugin-page-title">{t('plugins.title', '插件')}</h2>
            <p className="thread-subtitle">{t('plugins.subtitle_status', '查看插件安装与授权状态。在会话中说明需求，由负责该会话的助手按需调用已授权的插件能力。')}</p>
          </div>
          <div className="plugin-header-actions">
            <button type="button" className="primary-button" data-plugin-install-open
              onClick={openInstall} disabled={!canInstall}>
              {t('plugins.install', '安装插件')}
            </button>
            <button type="button" className="icon-button" aria-label={t('rendererNext.refresh', '刷新')}
              title={t('rendererNext.refresh', '刷新')} onClick={() => void load()} disabled={state === 'loading' || Boolean(busy)}>
              <Icon name="refresh" />
            </button>
          </div>
        </header>
      )}

      {installSuccessCard}
      {actionErrorCard}
      {state === 'loading' && (
        <div className="state-row" role="status"><Icon name="loader" />{t('plugins.loading', '正在读取插件…')}</div>
      )}
      {state === 'error' && (
        <div className="state-card plugin-error" role="alert">
          <Icon name="x-circle" />
          <div><strong>{t('plugins.load_failed', '读取插件失败')}</strong><p>{error}</p></div>
          <button type="button" className="text-button" onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
        </div>
      )}

      {state === 'ready' && !showDetail && (
        <>
          <div className="plugin-grid">
            <article className={`plugin-card edu-account-card${eduInstalled && !eduEnabled ? ' is-disabled' : ''}`} data-edu-card>
              {eduRow ? (
                <div className="plugin-card-main" role="button" tabIndex={0} data-plugin-name={EDUSEED_PACKAGE}
                  onClick={() => openDetail(EDUSEED_PACKAGE)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                    if (event.key === 'Enter' || event.key === ' ') {
                      event.preventDefault();
                      openDetail(EDUSEED_PACKAGE);
                    }
                  }}>
                  {eduCardBody}
                </div>
              ) : (
                <div className="plugin-card-main">{eduCardBody}</div>
              )}
              {eduBotRow}
              <div className="edu-card-actions">{eduCardActions}</div>
            </article>

            {otherRows.map((row) => {
              const description = localizeDescription(row.manifest, lang);
              const version = row.manifest?.version;
              return (
                <article key={row.name} className={`plugin-card${row.enabled ? '' : ' is-disabled'}`}>
                  <button type="button" className="plugin-card-main" data-plugin-name={row.name}
                    onClick={() => openDetail(row.name)}>
                    <span className="plugin-card-icon"><Icon name="puzzle" /></span>
                    <span className="plugin-card-body">
                      <span className="plugin-card-title-row">
                        <span className="plugin-card-name">{localizeName(row.manifest, lang) || row.display_name || row.name}</span>
                        <span className={`plugin-status${row.enabled ? ' is-enabled' : ''}`}>
                          {row.enabled ? t('plugins.enabled', '已启用') : t('plugins.disabled', '已停用')}
                        </span>
                        {version && <span className="plugin-version-chip">v{version}</span>}
                      </span>
                      {description && <span className="plugin-card-desc">{description}</span>}
                      <span className="plugin-card-meta">
                        <span className="plugin-card-meta-item">{t(`plugins.kind_${row.kind}`, row.kind)}</span>
                        {row.updated_at && (
                          <span className="plugin-card-meta-item">{formatUpdatedAt(row.updated_at, lang)}</span>
                        )}
                        {typeof row.skill_count === 'number' && (
                          <span className="plugin-card-meta-item">{t('plugins.skills_count', '技能 {count}', { count: row.skill_count })}</span>
                        )}
                      </span>
                    </span>
                  </button>
                </article>
              );
            })}
          </div>
          {otherRows.length === 0 && (
            <p className="plugin-empty-note">{t('plugins.empty_other_hint', '其他插件可通过右上角「安装插件」添加。')}</p>
          )}
        </>
      )}

      {showDetail && selectedRow && (
        <div className="plugin-detail-view">
          <div className="plugin-detail-top">
            <button type="button" className="text-button plugin-back" data-plugin-back
              onClick={() => { setSelected(null); setActionError(''); }}>
              <Icon name="chevron-left" />{t('plugins.back', '返回')}
            </button>
          </div>
          <article className="plugin-detail-card" data-plugin-detail={selectedRow.name}
            data-plugin-detail-state={selectedRow.enabled ? 'enabled' : 'disabled'}>
            <div className="plugin-detail-header">
              <span className="plugin-detail-hero" aria-hidden="true"><Icon name="edu-hero" /></span>
              <span className="plugin-card-icon"><Icon name="puzzle" /></span>
              <div className="plugin-detail-heading">
                <div className="plugin-detail-title-row">
                  <h3 id="plugin-detail-title" className="plugin-detail-title">{selectedName}</h3>
                  {(!selectedCanRemove || !selectedCanDisable) && (
                    <span className="plugin-status is-builtin">{t('plugins.builtin', '内置组件')}</span>
                  )}
                  <span className={`plugin-status${selectedRow.enabled ? ' is-enabled' : ''}`}>
                    {selectedRow.enabled ? t('plugins.enabled', '已启用') : t('plugins.disabled', '已停用')}
                  </span>
                </div>
                {selectedDescription && <p className="plugin-detail-tagline">{selectedDescription}</p>}
              </div>
            </div>
            {(selectedCanDisable || selectedCanRemove) && (
              <div className="plugin-actions plugin-detail-actions">
                {selectedCanDisable && (
                  <button type="button" className="primary-button"
                    data-plugin-action={selectedRow.enabled ? 'disable' : 'enable'} disabled={Boolean(busy)}
                    onClick={() => void runAction(selectedRow, selectedRow.enabled ? 'disable' : 'enable')}>
                    {busy === `${selectedRow.name}:${selectedRow.enabled ? 'disable' : 'enable'}`
                      ? t('plugins.busy', '处理中…')
                      : selectedRow.enabled ? t('plugins.disable', '停用') : t('plugins.enable', '启用')}
                  </button>
                )}
                {selectedCanRemove && (
                  <button type="button" className="text-button danger-text" data-plugin-action="remove" disabled={Boolean(busy)}
                    onClick={() => setConfirmRemove(selectedRow)}>
                    {t('plugins.remove', '移除')}
                  </button>
                )}
              </div>
            )}
            <section className="plugin-detail-section plugin-config-section">
              <h4 className="plugin-detail-section-title">{t('plugins.edu_section_title', '教育平台连接')}</h4>
              <PluginConfigPanel key={selectedRow.name} pkg={selectedRow} t={t} generation={accountGeneration}
                eduCapabilities={eduCapabilities}
                onOpenEducation={onOpenEducation} onEducationSignIn={onEducationSignIn} />
            </section>
            <section className="plugin-detail-section">
              <h4 className="plugin-detail-section-title">{t('plugins.detail_section_info', '基本信息')}</h4>
              <div className="plugin-detail-rows">
                {selectedInfoRows.map((row) => (
                  <div className="plugin-detail-row" key={row.label}>
                    <span className="plugin-detail-fi"><Icon name={row.icon} /></span>
                    <span className="plugin-detail-label">{row.label}</span>
                    <span className="plugin-detail-value">{row.value}</span>
                  </div>
                ))}
              </div>
            </section>
            <section className="plugin-detail-section">
              <h4 className="plugin-detail-section-title">
                {t('plugins.detail_section_skills', '技能（{count}）', { count: selectedSkills.length })}
              </h4>
              {selectedSkills.length > 0 ? (
                <div className="plugin-chip-row">
                  {selectedSkills.map((skill) => (
                    <span className="plugin-chip" key={skill} title={skill}>
                      <span className="plugin-chip-icon"><Icon name={skillIcon(skill)} /></span>
                      {skillLabel(skill)}
                    </span>
                  ))}
                </div>
              ) : (
                <p className="plugin-install-hint">{t('plugins.no_skills', '无技能')}</p>
              )}
            </section>
            {selectedCommands.length > 0 && (
              <details className="plugin-detail-tech">
                <summary>{t('plugins.detail_section_commands_count', '技术详情：对话可用命令（{count}）', { count: selectedCommands.length })}</summary>
                <div className="plugin-chip-row">
                  {selectedCommands.map((command) => <span className="plugin-chip" key={command}>{command}</span>)}
                </div>
              </details>
            )}
            {selectedRow.name !== EDUSEED_PACKAGE && (
              <div className="plugin-detail-iframe-section">
                <PluginIframeHost
                  key={JSON.stringify([selectedRow.name, selectedRow.enabled, selectedRow.updated_at, selectedRow.manifest?.version, accountGeneration.current])}
                  pkg={selectedRow} t={t} accountGeneration={accountGeneration} />
              </div>
            )}
          </article>
        </div>
      )}

      {confirmRemove && (
        <div data-ui-modal-root="true" className="plugin-confirm">
          <div ref={removeDialog} className="plugin-confirm-panel" role="alertdialog" aria-modal="true"
            aria-labelledby="plugin-remove-title" aria-describedby="plugin-remove-desc" tabIndex={-1}>
            <h3 id="plugin-remove-title">{t('plugins.remove_title', '移除插件')}</h3>
            <p id="plugin-remove-desc">{t('plugins.remove_desc', '确定移除 {name}？其技能将不再可用。', { name: confirmRemove.display_name || confirmRemove.name })}</p>
            <div className="plugin-confirm-actions">
              <button type="button" className="text-button" data-plugin-remove-cancel disabled={Boolean(busy)} onClick={() => setConfirmRemove(null)}>
                {t('plugins.cancel', '取消')}
              </button>
              <button type="button" className="primary-button danger-button" data-plugin-remove-confirm
                disabled={Boolean(busy)} onClick={() => void runAction(confirmRemove, 'remove')}>
                {busy === `${confirmRemove.name}:remove` ? t('plugins.busy', '处理中…') : t('plugins.remove', '移除')}
              </button>
            </div>
          </div>
        </div>
      )}
      {installOpen && (
        <div data-ui-modal-root="true" className="plugin-confirm">
          <div ref={installDialog} className="plugin-confirm-panel plugin-install-panel" role="dialog"
            aria-modal="true" aria-labelledby="plugin-install-title" aria-describedby="plugin-install-desc" tabIndex={-1}>
            <h3 id="plugin-install-title">{t('plugins.install_title', '安装插件')}</h3>
            <p id="plugin-install-desc">{t('plugins.install_desc', '确认后在后台执行 cogseed-pkg install；不会安装 npm/pip 依赖。')}</p>
            <div className="plugin-install-field">
              <label htmlFor="plugin-install-source">{t('plugins.install_source', '来源（本地目录或 Git URL）')}</label>
              <div className="plugin-install-source-row">
                <input id="plugin-install-source" data-plugin-install-source value={installSource}
                  onChange={(event) => setInstallSource(event.target.value)}
                  placeholder={t('plugins.install_source', '本地目录或 http(s) Git URL')}
                  disabled={Boolean(busy)} autoComplete="off" />
                <button type="button" className="text-button" data-plugin-install-pick
                  onClick={() => void pickDirectory()} disabled={Boolean(busy) || picking}>
                  {picking ? t('plugins.busy', '处理中…') : t('plugins.install_pick_dir', '选择本地目录…')}
                </button>
              </div>
              <p className="plugin-install-hint">{t('plugins.install_source_hint_candidate', '本地目录需已存在；Git URL 仅支持 http(s)，不会在此探测远端。')}</p>
            </div>
            <div className="plugin-install-field">
              <label htmlFor="plugin-install-name">{t('plugins.install_name', '插件名（英文/数字/._-）')}</label>
              <input id="plugin-install-name" data-plugin-install-name value={installName}
                onChange={(event) => setInstallName(event.target.value)}
                placeholder="my-plugin" disabled={Boolean(busy)} autoComplete="off" />
              <p className="plugin-install-hint">{t('plugins.install_name_hint_candidate', '必填；仅允许英文、数字、点、下划线和连字符，安装后不可更改。')}</p>
            </div>
            <div className="plugin-install-preview" data-plugin-install-preview>
              <strong>{t('plugins.install_preview', '即将安装')}</strong>
              <dl>
                <dt>{t('plugins.install_source', '来源')}</dt><dd>{installSource.trim() || '—'}</dd>
                <dt>{t('plugins.install_name', '包名')}</dt><dd>{installName.trim() || '—'}</dd>
              </dl>
            </div>
            {pickingError && <p className="plugin-install-error" role="alert">{pickingError}</p>}
            {installError && <p className="plugin-install-error" role="alert">{installError}</p>}
            <div className="plugin-confirm-actions">
              <button type="button" className="text-button" data-plugin-install-cancel
                disabled={Boolean(busy)} onClick={closeInstall}>
                {t('plugins.cancel', '取消')}
              </button>
              <button type="button" className="primary-button" data-plugin-install-confirm
                disabled={Boolean(busy) || picking} onClick={() => void submitInstall()}>
                {busy?.startsWith('install:') ? t('plugins.busy', '处理中…') : t('plugins.install_confirm', '确认安装')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

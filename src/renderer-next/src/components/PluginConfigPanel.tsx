import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { clearPluginLegacyConfig, disconnectPluginAuth, readPluginInfo, runPluginHealth, savePluginConfig, startPluginAuth, type PluginInfo } from '../api/pluginUi';
import type { PackageUiRow } from '../api/packages';
import type { EduCapabilitiesResult } from '../api/eduAccount';
import { buildEduConnectionModel, eduStatusLabelKey, eduStatusNoteKey, eduStatusTone } from '../eduSeedConnection';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { EDUSEED_PACKAGE } from '../../../shared/eduseed-bot-contract';
import { EduSeedBindingActions } from './EduSeedBindingActions';
import { SharedButton } from './SharedFormControls';
import { useModal } from './Modal';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';

const EMPTY_FORM = {
  server_url: '',
  api_key: '',
  student_id: '',
  role: '',
  cohort: '',
  course_id: '',
};

export function PluginConfigPanel({ pkg, t, generation, eduCapabilities, onOpenEducation, onEducationSignIn }: {
  pkg: PackageUiRow;
  t: T;
  generation: { current: number };
  eduCapabilities?: EduCapabilitiesResult | null;
  onOpenEducation?: (id: string) => void;
  onEducationSignIn?: () => Promise<void>;
}) {
  const isEduSeed = pkg.name === EDUSEED_PACKAGE;
  const [info, setInfo] = useState<PluginInfo | null>(null);
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [form, setForm] = useState(EMPTY_FORM);
  const [formOpen, setFormOpen] = useState(false);
  const [busy, setBusy] = useState<'save' | 'health' | 'auth' | 'legacy' | null>(null);
  const [authNotice, setAuthNotice] = useState('');
  const [authError, setAuthError] = useState('');
  const [confirmDisconnect, setConfirmDisconnect] = useState(false);
  const [actionError, setActionError] = useState('');
  const [saved, setSaved] = useState('');
  const [health, setHealth] = useState<'ok' | 'error' | null>(null);
  const [healthError, setHealthError] = useState('');
  const request = useRef(0);
  const awaitingHubLogin = useRef(false);
  const activeAction = useRef<symbol | null>(null);
  const disconnectDialog = useRef<HTMLDivElement>(null);

  const loadInfo = useCallback(async (preserveForm = false, quiet = false) => {
    const current = ++request.current;
    const account = generation.current;
    if (!quiet) setState('loading');
    setError('');
    try {
      const next = await readPluginInfo(pkg.name);
      if (current !== request.current || account !== generation.current) return;
      setInfo(next);
      if (!preserveForm) setForm({
        server_url: next.config.server_url || '',
        api_key: '',
        student_id: next.config.student_id || '',
        role: next.config.role || '',
        cohort: next.config.cohort || '',
        course_id: next.config.course_id || '',
      });
      setState('ready');
    } catch (cause) {
      if (current !== request.current || account !== generation.current) return;
      setInfo(null);
      setError(errorText(cause));
      setState('error');
    }
  }, [generation, pkg.name]);

  useLayoutEffect(() => {
    void loadInfo();
    return () => { request.current += 1; activeAction.current = null; };
  }, [loadInfo]);

  useEffect(() => {
    const cogseed = window.cogseed as (typeof window.cogseed & {
      onPushEvent?: (channel: string, callback: (event: { result?: string; name?: string }) => void) => (() => void) | void;
    }) | undefined;
    const off = cogseed?.onPushEvent?.('packages:auth-changed', (change) => {
      if (change?.name !== pkg.name) return;
      setAuthNotice('');
      setAuthError(change.result === 'failure' ? t('plugins.auth_failed_generic', '连接未完成，请在插件页面重试') : '');
      void loadInfo(true, true);
    });
    const offLogin = cogseed?.onPushEvent?.('hub-account:login-result', event => {
      if (!awaitingHubLogin.current) return;
      awaitingHubLogin.current = false;
      setAuthNotice('');
      if (event.result === 'failure') setAuthError(t('hub.account.error_start', '登录失败，请重试。'));
      else void loadInfo(true, true);
    });
    return () => {
      if (typeof off === 'function') off();
      if (typeof offLogin === 'function') offLogin();
    };
  }, [generation, loadInfo, pkg.name, t]);

  useModal(Boolean(confirmDisconnect), disconnectDialog, '[data-plugin-auth-disconnect-cancel]', () => {
    if (!activeAction.current) setConfirmDisconnect(false);
  });

  const startAuth = useCallback(async () => {
    if (!pkg.enabled || activeAction.current) return;
    const account = generation.current;
    const action = Symbol();
    activeAction.current = action;
    setBusy('auth');
    setAuthNotice('');
    setAuthError('');
    try {
      await startPluginAuth(pkg.name);
      if (account !== generation.current || activeAction.current !== action) return;
      setAuthNotice(t('plugins.auth_waiting_browser', '已在浏览器打开授权页，等待授权完成后刷新状态。'));
      await loadInfo(true, true);
    } catch (cause) {
      if (account === generation.current && activeAction.current === action) {
        setAuthError(errorText(cause));
      }
    } finally {
      if (account === generation.current && activeAction.current === action) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [generation, loadInfo, pkg.enabled, pkg.name, t]);

  const disconnectAuth = useCallback(async () => {
    if (activeAction.current) return;
    const account = generation.current;
    const action = Symbol();
    activeAction.current = action;
    setBusy('auth');
    setAuthNotice('');
    setAuthError('');
    try {
      const receipt = await disconnectPluginAuth(pkg.name);
      if (account !== generation.current || activeAction.current !== action) return;
      setConfirmDisconnect(false);
      setAuthNotice(isEduSeed && receipt.serverRevoked === false
        ? t('eduseed.lifecycle.revokeUnconfirmed', '本机已退出，平台撤销未确认。')
        : t('plugins.auth_disconnected', '已断开连接'));
      await loadInfo(true, true);
    } catch (cause) {
      if (account === generation.current && activeAction.current === action) {
        setAuthError(errorText(cause));
      }
    } finally {
      if (account === generation.current && activeAction.current === action) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [generation, isEduSeed, loadInfo, pkg.name, t]);

  const setField = (key: keyof typeof EMPTY_FORM, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
    setSaved('');
    setActionError('');
  };

  const safeError = (cause: unknown, secret: string) => {
    const message = errorText(cause);
    const redacted = secret ? message.split(secret).join('••••••••') : message;
    return redacted;
  };

  const save = useCallback(async () => {
    if (!info?.enabled || !pkg.enabled || activeAction.current) return;
    const account = generation.current;
    const action = Symbol();
    activeAction.current = action;
    const isCurrent = () => account === generation.current && activeAction.current === action;
    const submitted = { ...form };
    setBusy('save');
    setActionError('');
    setSaved('');
    try {
      const config: Record<string, string> = {};
      for (const key of ['server_url', 'student_id', 'role', 'cohort', 'course_id'] as const) {
        if (submitted[key].trim() !== (info.config[key] || '')) config[key] = submitted[key].trim();
      }
      if (submitted.api_key.trim()) config.api_key = submitted.api_key.trim();
      const result = await savePluginConfig(pkg.name, config);
      if (!isCurrent()) return;
      if (!result.ok) throw new Error(result.error || t('plugins.config_save_failed', '保存配置失败'));
      setForm((current) => ({ ...current, api_key: '' }));
      setSaved(result.identity?.person_id
        ? t('plugins.config_saved_id', '配置已保存（识别为 {id}）', { id: result.identity.person_id })
        : t('plugins.config_saved', '配置已保存'));
      await loadInfo();
    } catch (cause) {
      if (isCurrent()) setActionError(safeError(cause, submitted.api_key.trim()));
    } finally {
      if (isCurrent()) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [form, generation, info, loadInfo, pkg.enabled, pkg.name, t]);

  const canHealth = Boolean(info?.enabled && info.skills.length
    && info.ui?.commands.includes('health') && pkg.enabled);
  const healthSkill = info ? pickHealthSkill(info) : '';

  const diagnose = useCallback(async () => {
    if (!canHealth || !healthSkill || activeAction.current) return;
    const account = generation.current;
    const action = Symbol();
    activeAction.current = action;
    const isCurrent = () => account === generation.current && activeAction.current === action;
    setBusy('health');
    setHealth(null);
    setHealthError('');
    try {
      const result = await runPluginHealth(pkg.name, healthSkill);
      if (!isCurrent()) return;
      if (!result.ok) throw new Error(result.error || 'health check failed');
      setHealth('ok');
    } catch (cause) {
      if (isCurrent()) {
        setHealth('error');
        setHealthError(safeError(cause, form.api_key));
      }
    } finally {
      if (isCurrent()) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [canHealth, form.api_key, generation, healthSkill, pkg.name]);

  const clearLegacy = useCallback(async () => {
    if (activeAction.current) return;
    const account = generation.current;
    const action = Symbol();
    activeAction.current = action;
    setBusy('legacy');
    setActionError('');
    setSaved('');
    try {
      const result = await clearPluginLegacyConfig(pkg.name);
      if (account !== generation.current || activeAction.current !== action) return;
      if (!result.ok) throw new Error(result.error || t('plugins.action_failed', '操作失败'));
      setSaved(t('plugins.edu_legacy_cleared', '旧版密钥已清除'));
      await loadInfo(true, true);
    } catch (cause) {
      if (account === generation.current && activeAction.current === action) setActionError(errorText(cause));
    } finally {
      if (account === generation.current && activeAction.current === action) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }, [generation, loadInfo, pkg.name, t]);

  if (state === 'loading') {
    return <div className="state-row" role="status"><Icon name="loader" />{t('plugins.info_loading', '正在读取插件信息…')}</div>;
  }
  if (state === 'error') {
    return (
      <div className="state-card plugin-error" role="alert">
        <Icon name="x-circle" />
        <div><strong>{t('plugins.info_failed', '读取插件信息失败')}</strong><p>{error}</p></div>
        <button type="button" className="text-button" onClick={() => void loadInfo()}>{t('rendererNext.retry', '重试')}</button>
      </div>
    );
  }
  if (!info) return null;

  const auth = info.auth;
  const legacyAuth = auth.method === 'legacy';
  const oauthConnected = auth.method === 'oauth' && auth.state === 'C';
  const authLabel = legacyAuth
    ? t('plugins.auth_legacy_title', '当前使用手工填写的 API Key')
    : auth.state === 'C'
    ? t('plugins.auth_connected', '已连接')
    : auth.state === 'B'
      ? t('plugins.auth_state_pending', '已登录，还差一步：请到浏览器完成确认')
      : auth.state === 'D'
        ? t('plugins.auth_state_ineligible', '这门课需要合作账号才能使用')
        : auth.state === 'F'
          ? t('plugins.auth_state_expired', '授权已失效，请重新授权后继续')
          : auth.last_error_code === 'identity_conflict' || auth.last_error_code === 'account_disabled'
            ? t('plugins.auth_state_needs_recovery', '需恢复')
            : t('plugins.auth_state_unconnected', '未连接');
  const authConflict = auth.state !== 'C'
    && (auth.last_error_code === 'identity_conflict' || auth.last_error_code === 'account_disabled');
  const authNeedsHub = auth.hub_signed_in === false && (auth.state === 'A' || auth.state === 'B');
  let authNote = auth.state === 'C'
    ? t('plugins.auth_ready', '已连接，可以直接在对话里使用。到期自动续期，无需操作。')
    : t('plugins.auth_note', '点「连接课程平台」后在浏览器里用你的 CogSeed 账号登录并确认课程身份。授权令牌只存本机，不会出现在对话或日志里。');
  if (auth.state === 'F') authNote = t('plugins.auth_state_expired', '授权已失效，请重新授权后继续；历史作品仍会保留');
  else if (auth.state === 'D') authNote = t('plugins.auth_state_ineligible', '这门课需要合作账号才能使用');
  else if (auth.last_error_code === 'identity_conflict') authNote = t('plugins.auth_state_conflict', '这个教育身份已经连到另一个 CogSeed 账号，请联系管理员核对');
  else if (auth.last_error_code === 'account_disabled') authNote = t('plugins.auth_state_account_disabled', '这个账号已被停用，请联系平台管理员恢复');
  else if (auth.last_error_code === 'account_switch') authNote = t('plugins.auth_state_switch_account', '已解除这个教育身份的连接，请用正确的账号重新连接');
  else if (auth.last_error_code === 'access_denied') authNote = t('plugins.auth_state_cancelled', '你已取消授权，尚未建立教育连接。可随时重新发起');
  else if (auth.corrupt) authNote = t('plugins.auth_state_corrupt', '本地授权信息已损坏，请重新连接');
  else if (authNeedsHub) authNote = t('plugins.auth_need_hub_login', '请先登录 CogSeed 账号，再连接课程平台');
  else if (legacyAuth) authNote = t('plugins.auth_legacy_note', '当前使用手工填写的 API Key；改用授权连接后不必再手工复制密钥。');
  else if (oauthConnected && auth.hub_signed_in === false) authNote = t('plugins.auth_hub_logged_out', '登录已失效，建议重新登录 CogSeed 账号（当前授权仍可用，但到期后无法自动续期）');

  const canStartAuth = pkg.enabled && !oauthConnected && auth.state !== 'D' && !authConflict
    && auth.hub_signed_in;
  const startLabel = auth.state === 'B'
    ? t('plugins.auth_resume', '去浏览器完成确认')
    : auth.method === 'legacy'
      ? t('plugins.auth_legacy_switch', '改用授权连接（推荐）')
      : auth.state === 'F' || auth.corrupt || auth.last_error_code === 'account_switch'
        ? t('plugins.auth_reconnect', '重新连接')
        : t('plugins.auth_connect', '连接课程平台');

  async function signIn() {
    if (!onEducationSignIn || activeAction.current) return;
    const action = Symbol();
    activeAction.current = action;
    awaitingHubLogin.current = true;
    setBusy('auth');
    setAuthError('');
    setAuthNotice('');
    try {
      await onEducationSignIn();
      if (activeAction.current === action && awaitingHubLogin.current) {
        setAuthNotice(t('rendererNext.loginWaiting', '请在浏览器中完成登录，再返回 CogSeed BOT。'));
      }
    } catch (cause) {
      awaitingHubLogin.current = false;
      if (activeAction.current === action) setAuthError(errorText(cause));
    } finally {
      if (activeAction.current === action) {
        activeAction.current = null;
        setBusy(null);
      }
    }
  }

  if (isEduSeed) {
    const eduModel = buildEduConnectionModel(info, eduCapabilities ?? null);
    const roleLabel = (role: string) => (role ? t(`eduseed.bot.role.${role}`, role) : '');
    const identityText = [eduModel.identity.name, roleLabel(eduModel.identity.role), eduModel.identity.org]
      .filter(Boolean).join(' · ');
    const identityFact = identityText
      ? `${identityText}${eduModel.identity.person ? `（${eduModel.identity.person}）` : ''}`
      : '';
    const platform = auth.server_url || info.config.server_url || '';
    const methodLabel = eduModel.grantAuthorized
      ? t('plugins.edu_method_joint', '一次同意，教学与班级能力共用一份授权')
      : eduModel.linked
        ? t('plugins.edu_method_joint_expired', '联合授权（本机授权已失效）')
        : eduModel.legacy
          ? t('plugins.edu_method_legacy', '旧版手工密钥')
          : t('plugins.edu_method_none', '未授权');
    const connectionFacts: Array<{ label: string; value: string; icon: string }> = [];
    if (platform) connectionFacts.push({ label: t('plugins.edu_fact_platform', '平台'), value: platform, icon: 'globe' });
    connectionFacts.push({ label: t('plugins.edu_fact_method', '授权方式'), value: methodLabel, icon: 'shield-check' });
    if (identityFact) connectionFacts.push({ label: t('plugins.edu_fact_identity', '教育身份'), value: identityFact, icon: 'user' });
    connectionFacts.push({
      label: t('plugins.edu_fact_token', '令牌'),
      value: t('plugins.edu_fact_token_value', '加密保存在本机，不会显示在界面或日志里'),
      icon: 'key',
    });
    connectionFacts.push({
      label: t('plugins.edu_fact_revoke', '撤销'),
      value: t('plugins.edu_fact_revoke_value', '可随时断开；断开后本机立即失去访问权，平台侧教育身份绑定保留'),
      icon: 'log-out',
    });
    const statusNote = t(eduStatusNoteKey(eduModel.status, eduModel.hubSignedIn));
    const tone = eduStatusTone(eduModel.status);
    const authActionsDisabled = Boolean(busy) || !pkg.enabled;
    const hubLoginAvailable = Boolean(onEducationSignIn);
    const manualKeyIgnored = info.config.manual_key_ignored === true || auth.method === 'oauth';
    const hasManualKey = info.config.has_manual_key === true || info.config.configured;
    const renderAuthActions = () => {
      if (eduModel.status === 'connected') {
        return (
          <>
            <SharedButton role="ghost" label={t('plugins.edu_disconnect', '断开连接')} disabled={Boolean(busy)}
              attrs={{ 'data-plugin-auth-disconnect': '' }} onClick={() => setConfirmDisconnect(true)} />
            <SharedButton role="primary" label={t('plugins.edu_reauth', '重新授权')} disabled={authActionsDisabled}
              attrs={{ 'data-plugin-auth-start': '' }} onClick={() => void startAuth()} />
          </>
        );
      }
      if (eduModel.status === 'needs_reauth') {
        return (
          <SharedButton role="primary" label={t('plugins.edu_reauth_start', '重新授权（浏览器确认一次）')}
            disabled={authActionsDisabled} attrs={{ 'data-plugin-auth-start': '' }} onClick={() => void startAuth()} />
        );
      }
      if (eduModel.status === 'pending') {
        return (
          <SharedButton role="primary" label={t('plugins.edu_resume', '去浏览器完成确认')}
            disabled={authActionsDisabled} attrs={{ 'data-plugin-auth-start': '' }} onClick={() => void startAuth()} />
        );
      }
      if (eduModel.status === 'legacy') {
        return (
          <SharedButton role="primary" label={t('plugins.edu_migrate', '迁移到联合授权')}
            disabled={authActionsDisabled} attrs={{ 'data-plugin-auth-start': '' }} onClick={() => void startAuth()} />
        );
      }
      if (eduModel.status === 'disconnected') {
        if (eduModel.hubSignedIn === false && hubLoginAvailable) {
          return (
            <SharedButton role="primary" label={t('plugins.edu_login_hub', '登录 CogSeed 账号')}
              disabled={Boolean(busy)} attrs={{ 'data-eduseed-hub-sign-in': '' }} onClick={() => void signIn()} />
          );
        }
        return (
          <SharedButton role="primary" label={t('plugins.edu_connect', '连接教育平台')}
            disabled={authActionsDisabled} attrs={{ 'data-plugin-auth-start': '' }} onClick={() => void startAuth()} />
        );
      }
      return null;
    };
    const advancedLegacy = manualKeyIgnored ? (
      hasManualKey ? (
        <details className="plugins-config-advanced">
          <summary>{t('plugins.edu_advanced', '高级')}</summary>
          <div className="plugins-advanced-body">
            <p className="plugins-advanced-title">{t('plugins.edu_legacy_title', '旧版手工 API Key')}</p>
            <p className="plugins-config-note">{t('plugins.edu_legacy_ignored', '当前已启用联合授权，手工密钥不会生效。如需改用手工密钥，请先断开授权连接。')}</p>
            <div className="plugins-advanced-actions">
              <SharedButton role="secondary" label={t('plugins.edu_legacy_clear', '清除旧版密钥')}
                disabled={Boolean(busy)} attrs={{ 'data-plugin-legacy-clear': '' }} onClick={() => void clearLegacy()} />
            </div>
          </div>
        </details>
      ) : null
    ) : (
      <details className="plugins-config-advanced" open={formOpen} onToggle={(event) => setFormOpen(event.currentTarget.open)}>
        <summary>{t('plugins.edu_advanced', '高级')}</summary>
        <div className="plugins-advanced-body">
          <p className="plugins-advanced-title">{t('plugins.edu_legacy_title', '旧版手工 API Key')}</p>
          <p className="plugins-config-note">{t('plugins.edu_legacy_note', '仅用于没有 CogSeed 账号或连接自建平台。联合授权是推荐方式。')}</p>
          <div className="plugin-install-field">
            <label htmlFor={`plugin-config-server-${pkg.name}`}>{t('plugins.config_server', '平台地址')}</label>
            <input id={`plugin-config-server-${pkg.name}`} data-plugin-config-server value={form.server_url}
              onChange={(event) => setField('server_url', event.target.value)} disabled={Boolean(busy)} autoComplete="url" />
          </div>
          <div className="plugins-config-fields">
            <div className="plugin-install-field">
              <label htmlFor={`plugin-config-key-${pkg.name}`}>{t('plugins.config_key', 'API Key')}</label>
              <input id={`plugin-config-key-${pkg.name}`} data-plugin-config-key type="password" value={form.api_key}
                onChange={(event) => setField('api_key', event.target.value)} disabled={Boolean(busy)}
                placeholder={info.config.configured ? '••••••••' : ''} autoComplete="new-password" />
              <p className="plugin-install-hint">{info.config.configured
                ? t('plugins.config_key_set', '已配置（只写不回显，留空保持不变）')
                : t('plugins.config_key_unset', '未配置')}</p>
            </div>
            <div className="plugin-install-field">
              <label htmlFor={`plugin-config-role-${pkg.name}`}>{t('plugins.config_role', '角色')}</label>
              <select id={`plugin-config-role-${pkg.name}`} data-plugin-config-role value={form.role}
                onChange={(event) => setField('role', event.target.value)} disabled={Boolean(busy)}>
                <option value="">{t('plugins.config_role_auto', '自动识别（推荐）')}</option>
                <option value="student">{t('plugins.config_role_student', '学生')}</option>
                <option value="teacher">{t('plugins.config_role_teacher', '教师')}</option>
              </select>
            </div>
            <div className="plugin-install-field">
              <label htmlFor={`plugin-config-student-${pkg.name}`}>{t('plugins.config_student_id', '学生/教师 ID')}</label>
              <input id={`plugin-config-student-${pkg.name}`} data-plugin-config-student value={form.student_id}
                onChange={(event) => setField('student_id', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
            </div>
            <div className="plugin-install-field">
              <label htmlFor={`plugin-config-cohort-${pkg.name}`}>{t('plugins.config_cohort', '班级（可选）')}</label>
              <input id={`plugin-config-cohort-${pkg.name}`} data-plugin-config-cohort value={form.cohort}
                onChange={(event) => setField('cohort', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
            </div>
            <div className="plugin-install-field">
              <label htmlFor={`plugin-config-course-${pkg.name}`}>{t('plugins.config_course', '课程（可选）')}</label>
              <input id={`plugin-config-course-${pkg.name}`} data-plugin-config-course value={form.course_id}
                onChange={(event) => setField('course_id', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
            </div>
          </div>
          {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
          {saved && <p className="plugin-config-saved" role="status">{saved}</p>}
          <div className="plugins-config-actions">
            <SharedButton role="secondary" label={busy === 'save' ? t('plugins.busy', '处理中…') : t('plugins.config_save', '保存配置')}
              disabled={Boolean(busy) || !info.enabled || !pkg.enabled} attrs={{ 'data-plugin-config-save': '' }} onClick={() => void save()} />
            {canHealth && (
              <SharedButton role="secondary" label={busy === 'health' ? t('plugins.busy', '处理中…') : t('plugins.config_test', '测试连接')}
                disabled={Boolean(busy) || !pkg.enabled} attrs={{ 'data-plugin-health': '' }} onClick={() => void diagnose()} />
            )}
            {hasManualKey && (
              <SharedButton role="secondary" label={t('plugins.edu_legacy_clear', '清除旧版密钥')}
                disabled={Boolean(busy)} attrs={{ 'data-plugin-legacy-clear': '' }} onClick={() => void clearLegacy()} />
            )}
          </div>
          {health === 'ok' && <p className="plugin-config-saved" role="status" data-plugin-health-result="ok">{t('plugins.config_test_ok', '连接正常')}</p>}
          {health === 'error' && <p className="plugin-install-error" role="alert" data-plugin-health-result="error">{healthError}</p>}
          <div className="plugin-install-hint">{t('plugins.health_hint', '由你主动触发；只使用已声明 health 的插件技能。')}</div>
        </div>
      </details>
    );
    return (
      <section className="plugin-config-panel" aria-label={t('plugins.config_title', '平台配置')}
        data-plugin-info data-plugin-auth-state={auth.state} data-plugin-auth-method={auth.method}>
        <div className="plugins-edu-connect" data-plugin-auth data-edu-state={eduModel.status}
          data-edu-capabilities={eduModel.capabilities.length}>
          <div className="plugins-edu-conn-row">
            <div className="plugins-edu-status-row">
              <span className={`ui-status-pill${tone ? ` ui-status-pill--${tone}` : ''}`} role="status" data-plugin-auth-badge>
                {t(eduStatusLabelKey(eduModel.status))}
              </span>
              {identityText && <span className="plugins-edu-identity">{identityText}</span>}
            </div>
            <div className="plugins-edu-actions">{renderAuthActions()}</div>
          </div>
          {eduModel.status !== 'connected' && <p className="plugins-edu-note">{statusNote}</p>}
          {connectionFacts.length > 0 && (
            <details className="plugins-edu-details">
              <summary>{t('plugins.edu_details', '连接详情')}</summary>
              <dl className="plugins-edu-facts">
                {connectionFacts.map((fact) => (
                  <div className="plugins-edu-fact" key={fact.label}>
                    <span className="plugins-fi"><Icon name={fact.icon} /></span>
                    <span className="plugins-fi-text"><dt>{fact.label}</dt><dd>{fact.value}</dd></span>
                  </div>
                ))}
              </dl>
            </details>
          )}
        </div>
        {authNotice && <p className="plugin-config-saved" role="status" data-plugin-auth-notice>{authNotice}</p>}
        {authError && <p className="plugin-install-error" role="alert" data-plugin-auth-error>{authError}</p>}
        <EduSeedBindingActions t={t} generation={generation} onOpen={onOpenEducation} />
        {advancedLegacy}
        {confirmDisconnect && (
          <div data-ui-modal-root="true" className="plugin-confirm">
            <div ref={disconnectDialog} className="plugin-confirm-panel" role="alertdialog" aria-modal="true"
              aria-labelledby="plugin-auth-disconnect-title" aria-describedby="plugin-auth-disconnect-desc" tabIndex={-1}>
              <h3 id="plugin-auth-disconnect-title">{t('plugins.auth_confirm_disconnect_title', '断开课程平台连接')}</h3>
              <p id="plugin-auth-disconnect-desc">{t('eduseed.lifecycle.disconnectConfirm', '退出本机绑定后，教育 BOT 将暂停课程读写。BOT 和本地历史会保留。')}</p>
              <div className="plugin-confirm-actions">
                <button type="button" className="text-button" data-plugin-auth-disconnect-cancel
                  disabled={Boolean(busy)} onClick={() => setConfirmDisconnect(false)}>
                  {t('plugins.auth_cancel', '取消')}
                </button>
                <button type="button" className="primary-button danger-button" data-plugin-auth-disconnect-confirm
                  disabled={Boolean(busy)} onClick={() => void disconnectAuth()}>
                  {busy === 'auth' ? t('plugins.busy', '处理中…') : t('plugins.auth_confirm_disconnect_ok', '断开')}
                </button>
              </div>
            </div>
          </div>
        )}
      </section>
    );
  }

  return (
    <section className="plugin-config-panel" aria-label={t('plugins.config_title', '平台配置')}
      data-plugin-info data-plugin-auth-state={auth.state} data-plugin-auth-method={auth.method}>
      <div className="plugin-config-status">
        <span className="plugin-status">{info.config.configured ? t('plugins.config_configured', '已配置') : t('plugins.config_not_configured', '未配置')}</span>
      </div>
      <dl className="plugin-facts">
        <dt>{t('plugins.config_server', '平台地址')}</dt>
        <dd>{info.config.server_url || '—'}</dd>
        <dt>{t('plugins.config_role', '角色')}</dt>
        <dd>{info.config.role ? t(`plugins.config_role_${info.config.role}`, info.config.role) : '—'}</dd>
        <dt>{t('plugins.config_student_id', '学生/教师 ID')}</dt>
        <dd>{info.config.student_id || '—'}</dd>
        {info.auth.person_id && <><dt>{t('plugins.config_identity', '识别结果')}</dt><dd>{info.auth.person_id}</dd></>}
      </dl>

      <div className="plugin-auth-section" data-plugin-auth>
        <div className="plugin-config-status">
          <span className={`plugin-status${auth.state === 'C' ? ' is-enabled' : ''}`} data-plugin-auth-badge>{authLabel}</span>
          {auth.masked_access && <code>{auth.masked_access}</code>}
        </div>
        <p className="plugin-install-hint">{authNote}</p>
        {authNotice && <p className="plugin-config-saved" role="status" data-plugin-auth-notice>{authNotice}</p>}
        {authError && <p className="plugin-install-error" role="alert" data-plugin-auth-error>{authError}</p>}
        <div className="plugin-actions">
          {oauthConnected ? (
            <button type="button" className="text-button danger-text" data-plugin-auth-disconnect
              disabled={Boolean(busy)} onClick={() => setConfirmDisconnect(true)}>
              {isEduSeed ? t('eduseed.lifecycle.disconnect', '退出绑定') : t('plugins.auth_disconnect', '断开连接')}
            </button>
          ) : canStartAuth ? (
            <SharedButton role="primary" attrs={{ 'data-plugin-auth-start': '' }} disabled={Boolean(busy)}
              label={busy === 'auth' ? t('plugins.busy', '处理中…') : startLabel} onClick={() => void startAuth()} />
          ) : isEduSeed && pkg.enabled && authNeedsHub && onEducationSignIn ? (
            <SharedButton role="primary" attrs={{ 'data-eduseed-hub-sign-in': '' }} disabled={Boolean(busy)}
              label={busy === 'auth' ? t('hub.account.signing_in') : t('hub.account.sign_in')} onClick={() => void signIn()} />
          ) : null}
        </div>
        {isEduSeed && <EduSeedBindingActions t={t} generation={generation} onOpen={onOpenEducation} />}
      </div>

      <details className="plugin-config-form" open={formOpen} onToggle={(event) => setFormOpen(event.currentTarget.open)}>
        <summary>{t('plugins.config_edit', '编辑配置')}</summary>
        <p className="plugin-install-hint">{t('plugins.config_note', '会话负责助手调用插件时使用这里的凭据；密钥只存本机，不出现在对话或日志中。')}</p>
        <div className="plugin-install-field">
          <label htmlFor={`plugin-config-server-${pkg.name}`}>{t('plugins.config_server', '平台地址')}</label>
          <input id={`plugin-config-server-${pkg.name}`} data-plugin-config-server value={form.server_url}
            onChange={(event) => setField('server_url', event.target.value)} disabled={Boolean(busy)} autoComplete="url" />
        </div>
        <div className="plugin-install-field">
          <label htmlFor={`plugin-config-key-${pkg.name}`}>{t('plugins.config_key', 'API Key')}</label>
          <input id={`plugin-config-key-${pkg.name}`} data-plugin-config-key type="password" value={form.api_key}
            onChange={(event) => setField('api_key', event.target.value)} disabled={Boolean(busy)}
            placeholder={info.config.configured ? '••••••••' : ''} autoComplete="new-password" />
          <p className="plugin-install-hint">{info.config.configured
            ? t('plugins.config_key_set', '已配置（只写不回显，留空保持不变）')
            : t('plugins.config_key_unset', '未配置')}</p>
        </div>
        <div className="plugin-config-grid">
          <div className="plugin-install-field">
            <label htmlFor={`plugin-config-role-${pkg.name}`}>{t('plugins.config_role', '角色')}</label>
            <select id={`plugin-config-role-${pkg.name}`} data-plugin-config-role value={form.role}
              onChange={(event) => setField('role', event.target.value)} disabled={Boolean(busy)}>
              <option value="">{t('plugins.config_role_auto', '自动识别（推荐）')}</option>
              <option value="student">{t('plugins.config_role_student', '学生')}</option>
              <option value="teacher">{t('plugins.config_role_teacher', '教师')}</option>
            </select>
          </div>
          <div className="plugin-install-field">
            <label htmlFor={`plugin-config-student-${pkg.name}`}>{t('plugins.config_student_id', '学生/教师 ID')}</label>
            <input id={`plugin-config-student-${pkg.name}`} data-plugin-config-student value={form.student_id}
              onChange={(event) => setField('student_id', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
          </div>
          <div className="plugin-install-field">
            <label htmlFor={`plugin-config-cohort-${pkg.name}`}>{t('plugins.config_cohort', '班级（可选）')}</label>
            <input id={`plugin-config-cohort-${pkg.name}`} data-plugin-config-cohort value={form.cohort}
              onChange={(event) => setField('cohort', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
          </div>
          <div className="plugin-install-field">
            <label htmlFor={`plugin-config-course-${pkg.name}`}>{t('plugins.config_course', '课程（可选）')}</label>
            <input id={`plugin-config-course-${pkg.name}`} data-plugin-config-course value={form.course_id}
              onChange={(event) => setField('course_id', event.target.value)} disabled={Boolean(busy)} autoComplete="off" />
          </div>
        </div>
        {actionError && <p className="plugin-install-error" role="alert">{actionError}</p>}
        {saved && <p className="plugin-config-saved" role="status">{saved}</p>}
        <div className="plugin-actions">
          <button type="button" className="primary-button" data-plugin-config-save
            disabled={Boolean(busy) || !info.enabled || !pkg.enabled} onClick={() => void save()}>
            {busy === 'save' ? t('plugins.busy', '处理中…') : t('plugins.config_save', '保存配置')}
          </button>
        </div>
      </details>

      <div className="plugin-health">
        <div>
          <strong>{t('plugins.health', '健康诊断')}</strong>
          <p className="plugin-install-hint">{t('plugins.health_hint', '由你主动触发；只使用已声明 health 的插件技能。')}</p>
        </div>
        {canHealth ? (
          <button type="button" className="text-button" data-plugin-health disabled={Boolean(busy)} onClick={() => void diagnose()}>
            {busy === 'health' ? t('plugins.busy', '处理中…') : t('plugins.health_run', '运行健康诊断')}
          </button>
        ) : (
          <p className="plugin-install-hint" data-plugin-health-unavailable>
            {t('plugins.health_unavailable', '该插件未启用、未声明 health 或没有可用技能。')}
          </p>
        )}
        {health === 'ok' && <p className="plugin-config-saved" role="status" data-plugin-health-result="ok">{t('plugins.config_test_ok', '连接正常')}</p>}
        {health === 'error' && <p className="plugin-install-error" role="alert" data-plugin-health-result="error">{healthError}</p>}
      </div>
      {confirmDisconnect && (
        <div data-ui-modal-root="true" className="plugin-confirm">
          <div ref={disconnectDialog} className="plugin-confirm-panel" role="alertdialog" aria-modal="true"
            aria-labelledby="plugin-auth-disconnect-title" aria-describedby="plugin-auth-disconnect-desc" tabIndex={-1}>
            <h3 id="plugin-auth-disconnect-title">{t('plugins.auth_confirm_disconnect_title', '断开课程平台连接')}</h3>
            <p id="plugin-auth-disconnect-desc">{isEduSeed
              ? t('eduseed.lifecycle.disconnectConfirm', '退出本机绑定后，教育 BOT 将暂停课程读写。BOT 和本地历史会保留。')
              : t('plugins.auth_confirm_disconnect', '断开后本机将不再持有该平台的授权，插件无法再访问课程数据。确定断开？')}</p>
            <div className="plugin-confirm-actions">
              <button type="button" className="text-button" data-plugin-auth-disconnect-cancel
                disabled={Boolean(busy)} onClick={() => setConfirmDisconnect(false)}>
                {t('plugins.auth_cancel', '取消')}
              </button>
              <button type="button" className="primary-button danger-button" data-plugin-auth-disconnect-confirm
                disabled={Boolean(busy)} onClick={() => void disconnectAuth()}>
                {busy === 'auth' ? t('plugins.busy', '处理中…') : t('plugins.auth_confirm_disconnect_ok', '断开')}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

function pickHealthSkill(info: PluginInfo): string {
  const role = info.config.role === 'teacher' ? 'teacher' : 'student';
  return info.skills.find((skill) => skill.toLowerCase().includes(role)) || info.skills[0] || '';
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

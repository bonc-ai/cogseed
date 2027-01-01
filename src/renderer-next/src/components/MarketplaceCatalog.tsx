import { useEffect, useMemo, useRef, useState } from 'react';
import { accountSettings } from '../api/desktopSettings';
import {
  installMarketplaceContent,
  marketplaceCategoryLabel,
  marketplaceDescription,
  marketplaceExampleTexts,
  marketplaceSkillLabels,
  marketplaceStringList,
  marketplaceUpdateAvailable,
  readInstalledMarketplaceState,
  readMarketplaceAgentInstallPlan,
  readMarketplaceCatalog,
  readMarketplaceCategories,
  requestMarketplaceCheck,
  setMarketplaceContentEnabled,
  uninstallMarketplaceContent,
  type MarketplaceAgentInstallPlan,
  type MarketplaceCatalogRow,
  type MarketplaceCategory,
  type MarketplaceInstallResult,
  type MarketplaceInstalledMap,
  type MarketplaceInstalledState,
  type MarketplaceKind,
} from '../api/marketplace';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Icon } from './Icon';
import { Button, Field } from './SharedFormControls';
import { SharedSegments } from './SharedPageParts';
import './marketplace-catalog.css';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error' | 'signed-out';
type PendingInstallOverride = { row: MarketplaceCatalogRow; update: boolean; result: MarketplaceInstallResult };

class MarketplaceInstallNeedsConsent extends Error {
  constructor(readonly pending: PendingInstallOverride) {
    super('marketplace_install_needs_consent');
  }
}
type Operation = 'install' | 'update' | 'uninstall' | 'enable' | 'disable';

const SEARCH_DEBOUNCE_MS = 250;

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function installFailureMessage(result: MarketplaceInstallResult, row: MarketplaceCatalogRow, t: T): string {
  if (result.marketplaceReason === 'content_disabled') {
    return t('marketplace.disabled_hint', 'Hub 已停用此技能，无法新安装或开始新的使用。本机副本和已开始的任务保留；恢复后沿用你的原有启停选择。');
  }
  if (result.marketplaceAppUpdateRequired) {
    return t('marketplace.app_update_required',
      '需要 CogSeed {minimum} 或更高版本（当前 {current}），请更新 CogSeed 后再安装。', {
        minimum: result.marketplaceMinAppVersion || row.min_app_version || row.minAppVersion || '',
        current: result.marketplaceCurrentAppVersion || row.currentAppVersion || '',
      });
  }
  return t('marketplace.install_failed', '安装失败：{reason}', {
    reason: result.error || t('marketplace.action_failed_retry_later', '市场暂时不可用，请稍后重试。'),
  });
}

function planBlockedText(plan: MarketplaceAgentInstallPlan, t: T): string | null {
  const blocked = plan.items.filter(item =>
    item.action === 'blocked_disabled' || item.action === 'blocked_builtin_unsupported');
  if (!blocked.length) return null;
  const lines = blocked.map(item => `• ${item.name || item.id}: ${item.action === 'blocked_disabled'
    ? t('marketplace.agent_plan_blocked_disabled', '已被 Hub 停用。请联系发布者恢复，或安装其他智能体。')
    : t('marketplace.agent_plan_blocked_builtin', '用到的内置能力在这台设备上不可用。请更新 CogSeed 后再试。')}`).join('\n');
  return `${t('marketplace.agent_plan_blocked_intro', '这个智能体现在无法安装：')}\n\n${lines}`;
}

export function MarketplaceCatalog({ kind, t, lang, accountGeneration, onContentChanged }: {
  kind: MarketplaceKind;
  t: T;
  lang: string;
  accountGeneration: { current: number };
  onContentChanged?: () => void;
}) {
  const [categories, setCategories] = useState<MarketplaceCategory[]>([]);
  const [category, setCategory] = useState('');
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const [rows, setRows] = useState<MarketplaceCatalogRow[]>([]);
  const [installed, setInstalled] = useState<MarketplaceInstalledMap>({});
  const [state, setState] = useState<LoadState>('loading');
  const [error, setError] = useState('');
  const [operationErrors, setOperationErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<{ id: string; action: Operation } | null>(null);
  const [selected, setSelected] = useState<MarketplaceCatalogRow | null>(null);
  const [overridePending, setOverridePending] = useState<PendingInstallOverride | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const request = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current += 1; };
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setQuery(search.trim()), SEARCH_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    let cancelled = false;
    void readMarketplaceCategories().then((list) => {
      if (!cancelled && mounted.current) setCategories(list);
    }).catch(() => {
      // Category labels fall back to the raw code; the catalog's own error state covers the list.
    });
    return () => { cancelled = true; };
  }, [accountGeneration]);

  useEffect(() => {
    const offLogin = window.cogseed?.onPushEvent?.('hub-account:login-result', () => setReloadToken(value => value + 1));
    const offState = window.cogseed?.onPushEvent?.('hub-account:state-changed', () => setReloadToken(value => value + 1));
    // Marketplace reconciliation and remote changes can update what is installed while the page is open.
    const offInstalls = window.cogseed?.onPushEvent?.('marketplace:installs-changed', () => setReloadToken(value => value + 1));
    const offReconcile = window.cogseed?.onPushEvent?.('marketplace:reconcile-status', (event) => {
      if (event.state === 'done') setReloadToken(value => value + 1);
    });
    const offSkipped = window.cogseed?.onPushEvent?.('marketplace:resource-sync-skipped', () => setReloadToken(value => value + 1));
    void requestMarketplaceCheck().catch(() => { /* main frequency-gates and logs this background check */ });
    return () => { offLogin?.(); offState?.(); offInstalls?.(); offReconcile?.(); offSkipped?.(); };
  }, []);

  useEffect(() => {
    const seq = ++request.current;
    const generation = accountGeneration.current;
    const current = () => mounted.current && seq === request.current && generation === accountGeneration.current;
    setState('loading');
    setError('');
    void (async () => {
      try {
        const account = await accountSettings.status();
        if (!current()) return;
        if (account.release_enabled !== false && account.signed_in === false) {
          setRows([]);
          setInstalled({});
          setState('signed-out');
          return;
        }
        const [result, installedState] = await Promise.all([
          readMarketplaceCatalog(kind, {
            ...(category ? { category } : {}),
            ...(query ? { q: query } : {}),
          }),
          readInstalledMarketplaceState(kind).catch(() => ({} as MarketplaceInstalledMap)),
        ]);
        if (!current()) return;
        setRows(result.list);
        setInstalled(installedState);
        setState('ready');
      } catch (cause) {
        if (!current()) return;
        setRows([]);
        setError(errorText(cause));
        setState('error');
      }
    })();
  }, [accountGeneration, category, kind, query, reloadToken]);

  const categoryItems = useMemo(() => [
    {
      value: '',
      label: t('marketplace.all', '全部'),
      attrs: { 'data-marketplace-category': '' },
    },
    ...categories.map(item => ({
      value: item.code,
      label: marketplaceCategoryLabel(item, lang),
      attrs: { 'data-marketplace-category': item.code },
    })),
  ], [categories, lang, t]);

  const title = kind === 'agent'
    ? t('rendererNext.marketplace.agentsTitle', '平台智能体')
    : t('rendererNext.marketplace.skillsTitle', '平台技能');
  const filtering = Boolean(category || query);
  const reload = () => setReloadToken(value => value + 1);
  const clearFilters = () => { setSearch(''); setQuery(''); setCategory(''); };

  function clearOperationError(id: string) {
    setOperationErrors((previous) => {
      if (!(id in previous)) return previous;
      const next = { ...previous };
      delete next[id];
      return next;
    });
  }

  async function runOperation(row: MarketplaceCatalogRow, action: Operation, work: () => Promise<void>) {
    if (busy) return;
    const generation = accountGeneration.current;
    clearOperationError(row.id);
    setBusy({ id: row.id, action });
    try {
      await work();
      if (!mounted.current || generation !== accountGeneration.current) return;
      onContentChanged?.();
      setReloadToken(value => value + 1);
    } catch (cause) {
      if (!mounted.current || generation !== accountGeneration.current) return;
      if (cause instanceof MarketplaceInstallNeedsConsent) {
        setOverridePending(cause.pending);
        return;
      }
      setOperationErrors(previous => ({ ...previous, [row.id]: errorText(cause) }));
    } finally {
      if (mounted.current) setBusy(null);
    }
  }

  function installRow(row: MarketplaceCatalogRow, update: boolean) {
    if (busy) return;
    void runOperation(row, update ? 'update' : 'install', async () => {
      if (kind === 'agent') {
        let plan: MarketplaceAgentInstallPlan | null = null;
        try {
          plan = await readMarketplaceAgentInstallPlan(row);
        } catch {
          // A failed preview must not block the install: the install path re-plans and re-checks.
        }
        const blocked = plan ? planBlockedText(plan, t) : null;
        if (blocked) throw new Error(blocked);
      }
      const result = await installMarketplaceContent(kind, row);
      if (result.ok === false) {
        if (result.securityOverridable === true
          || (result.qualityReport && typeof result.qualityReport === 'object'
            && (result.qualityReport as { ok?: unknown }).ok === false)) {
          throw new MarketplaceInstallNeedsConsent({ row, update, result });
        }
        throw new Error(installFailureMessage(result, row, t));
      }
    });
  }

  function confirmInstallOverride() {
    const pending = overridePending;
    if (!pending || busy) return;
    setOverridePending(null);
    void runOperation(pending.row, pending.update ? 'update' : 'install', async () => {
      const result = await installMarketplaceContent(kind, pending.row, { acceptSecurityRisk: true });
      if (result.ok === false) throw new Error(installFailureMessage(result, pending.row, t));
    });
  }

  function uninstallRow(row: MarketplaceCatalogRow) {
    if (busy) return;
    void runOperation(row, 'uninstall', async () => {
      try {
        await uninstallMarketplaceContent(kind, row.id);
      } catch (cause) {
        throw new Error(t('marketplace.uninstall_failed', '卸载失败：{reason}', { reason: errorText(cause) }));
      }
    });
  }

  function toggleRow(row: MarketplaceCatalogRow, installedState: MarketplaceInstalledState) {
    if (busy) return;
    const next = !installedState.enabled;
    void runOperation(row, next ? 'enable' : 'disable', async () => {
      const enabled = await setMarketplaceContentEnabled(kind, row.id, next);
      if (enabled !== next) {
        throw new Error(t('rendererNext.connections.toggleRejected', '宿主拒绝了这次启停。'));
      }
    });
  }

  return (
    <section className="marketplace-catalog" data-marketplace-catalog={kind} data-marketplace-state={state}
      aria-labelledby={`marketplace-title-${kind}`}>
      <header className="marketplace-catalog-header">
        <h3 id={`marketplace-title-${kind}`}>{title}</h3>
        <Button iconOnly icon="refresh" label={t('rendererNext.marketplace.refresh', '刷新平台内容')}
          attrs={{ 'data-marketplace-refresh': '' }} disabled={state === 'loading' || busy !== null} onClick={reload} />
      </header>

      <div className="marketplace-catalog-filters">
        {categories.length > 0 && (
          <SharedSegments label={t('rendererNext.marketplace.categoryLabel', '按分类筛选')} value={category}
            items={categoryItems} onChange={setCategory} />
        )}
        <Field id={`marketplace-search-${kind}`} type="search" value={search} onChange={setSearch}
          ariaLabel={t('rendererNext.marketplace.searchLabel', '搜索平台内容')}
          placeholder={t('marketplace.search_ph', '搜索')}
          attrs={{ 'data-marketplace-search': kind }} />
      </div>

      {state === 'loading' && (
        <div className="state-row" role="status" data-marketplace-loading>
          <Icon name="loader" />{t('catalog.loading_platform', '正在加载平台内容')}
        </div>
      )}

      {state === 'error' && (
        <div className="state-card plugin-error" role="alert" data-marketplace-error>
          <Icon name="x-circle" />
          <div><strong>{t('marketplace.load_failed', '加载失败')}</strong><p>{error}</p></div>
          <Button size="sm" label={t('catalog.retry', '重试')} attrs={{ 'data-marketplace-retry': '' }} onClick={reload} />
        </div>
      )}

      {state === 'signed-out' && (
        <div className="empty-thread" data-marketplace-signed-out>
          <Icon name="lock" />
          <h3>{t('catalog.login_banner', '登录后查看更多平台内容；已安装的内容照常可用。')}</h3>
        </div>
      )}

      {state === 'ready' && rows.length === 0 && (
        <div className="state-row" data-marketplace-empty>
          <span>{filtering
            ? t('catalog.installed_no_match', '没有符合条件的内容')
            : t('marketplace.empty', '暂无内容')}</span>
          {filtering && <Button size="sm" role="ghost" label={t('rendererNext.marketplace.clearFilters', '清除筛选')}
            attrs={{ 'data-marketplace-clear': '' }} onClick={clearFilters} />}
        </div>
      )}

      {state === 'ready' && rows.length > 0 && (
        <ul className="marketplace-grid">
          {rows.map((row) => {
            const installedState = installed[row.id];
            const isInstalled = Boolean(installedState);
            const updateAvailable = marketplaceUpdateAvailable(row, installedState);
            const rowBusy = busy?.id === row.id ? busy.action : null;
            return (
              <li key={row.id} className="marketplace-card" data-marketplace-id={row.id}
                data-marketplace-installed={isInstalled ? 'true' : 'false'}
                data-marketplace-enabled={installedState ? String(installedState.enabled) : undefined}
                data-marketplace-update={updateAvailable ? 'true' : 'false'}>
                <div className="marketplace-card-heading">
                  <strong>{row.name}</strong>
                  {row.version && <span className="marketplace-card-version">
                    {t('marketplace.version', 'v{version}', { version: row.version })}
                  </span>}
                </div>
                {row.category && <p className="marketplace-card-category">
                  {categories.find(item => item.code === row.category)
                    ? marketplaceCategoryLabel(categories.find(item => item.code === row.category), lang)
                    : row.category}
                </p>}
                <p className="marketplace-card-description">
                  {marketplaceDescription(row, lang) || t('catalog.no_desc', '暂无说明')}
                </p>
                <div className="marketplace-card-actions">
                  {installationStateText(installedState, updateAvailable, t) && (
                    <span className="marketplace-card-state">
                      {installationStateText(installedState, updateAvailable, t)}
                    </span>
                  )}
                  <Button size="sm" label={t('rendererNext.marketplace.detail', '查看详情')}
                    attrs={{ 'data-marketplace-open': row.id }} onClick={() => setSelected(row)} />
                  {isInstalled ? (
                    updateAvailable && <Button size="sm" role="primary" label={t('marketplace.update', '更新')}
                      loading={rowBusy === 'update'} disabled={busy !== null}
                      attrs={{ 'data-marketplace-update': row.id }} onClick={() => installRow(row, true)} />
                  ) : (
                    <Button size="sm" role="primary" label={t('marketplace.install', '安装')}
                      loading={rowBusy === 'install'} disabled={busy !== null}
                      attrs={{ 'data-marketplace-install': row.id }} onClick={() => installRow(row, false)} />
                  )}
                </div>
                {operationErrors[row.id] && (
                  <p className="marketplace-operation-error" role="alert"
                    data-marketplace-operation-error={row.id}>{operationErrors[row.id]}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}

      {selected && (
        <MarketplaceDetailDialog kind={kind} row={selected} t={t} lang={lang} categories={categories}
          installed={installed[selected.id]} updateAvailable={marketplaceUpdateAvailable(selected, installed[selected.id])}
          busyAction={busy?.id === selected.id ? busy.action : null}
          error={operationErrors[selected.id]}
          onClose={() => setSelected(null)} onInstall={() => installRow(selected, false)}
          onUpdate={() => installRow(selected, true)} onToggle={() => {
            const current = installed[selected.id];
            if (current) toggleRow(selected, current);
          }} onUninstall={() => uninstallRow(selected)} />
      )}
      {overridePending && (() => {
        const result = overridePending.result;
        const security = result.securityBlocked === true || result.securityUnavailable === true
          || result.securityOverridable === true;
        const report = result.qualityReport && typeof result.qualityReport === 'object'
          ? result.qualityReport as { violations?: Array<{ rule?: string; suggested_fix?: string }> } : null;
        const lines = security
          ? (result.securityRuleIds ?? [])
          : (report?.violations ?? []).map(item => [item.rule, item.suggested_fix].filter(Boolean).join(' — '));
        return (
          <ContactsDialog title={t('marketplace.override_title', '仍要安装「{name}」吗？', { name: overridePending.row.name })}
            onClose={() => { if (!busy) setOverridePending(null); }}
            initialFocus="[data-marketplace-override-cancel]"
            footer={<>
              <Button role="secondary" label={t('marketplace.override_cancel', '不安装')}
                disabled={busy !== null} attrs={{ 'data-marketplace-override-cancel': '' }}
                onClick={() => setOverridePending(null)} />
              <Button role="danger" label={t('marketplace.override_confirm', '我了解风险，仍要安装')}
                loading={busy !== null} disabled={busy !== null}
                attrs={{ 'data-marketplace-override-confirm': '' }} onClick={confirmInstallOverride} />
            </>}>
            <div data-marketplace-override-dialog>
              <p>{security
                ? result.securityUnavailable
                  ? t('marketplace.override_unavailable_intro', '这次没能完成安全检查，所以我们无法判断这个技能是否安全：')
                  : t('marketplace.override_intro', '安全检查发现以下问题：')
                : installFailureMessage(result, overridePending.row, t)}</p>
              {lines.length > 0 && <ul>{lines.map((line, index) => <li key={`${index}-${line}`}>{line}</li>)}</ul>}
              <p>{t('marketplace.override_note', '安装后这个技能会一直标记为「你已知风险并选择安装」。')}</p>
            </div>
          </ContactsDialog>
        );
      })()}
    </section>
  );
}

function installationStateText(
  installed: MarketplaceInstalledState | undefined,
  updateAvailable: boolean,
  t: T,
): string {
  if (!installed) return '';
  if (!installed.enabled) return t('catalog.skill_off', '已停用');
  if (updateAvailable) return t('catalog.update_chip', '有更新');
  return t('marketplace.installed', '已安装');
}

function MarketplaceDetailDialog({ kind, row, t, lang, categories, installed, updateAvailable, busyAction,
  error, onClose, onInstall, onUpdate, onToggle, onUninstall }: {
  kind: MarketplaceKind;
  row: MarketplaceCatalogRow;
  t: T;
  lang: string;
  categories: MarketplaceCategory[];
  installed?: MarketplaceInstalledState;
  updateAvailable: boolean;
  busyAction: Operation | null;
  error?: string;
  onClose: () => void;
  onInstall: () => void;
  onUpdate: () => void;
  onToggle: () => void;
  onUninstall: () => void;
}) {
  const description = marketplaceDescription(row, lang);
  const tags = marketplaceStringList(row.tags);
  const does = marketplaceStringList(row.does);
  const examples = marketplaceExampleTexts(row, t('catalog.generic_example', '请用「{name}」帮我处理这项工作。', { name: row.name }));
  const skills = kind === 'agent' ? marketplaceSkillLabels(row) : [];
  const categoryName = categories.find(item => item.code === row.category);
  const meta = [
    categoryName ? marketplaceCategoryLabel(categoryName, lang) : row.category,
    row.version ? t('marketplace.version', 'v{version}', { version: row.version }) : '',
  ].filter(Boolean).join(' · ');
  const busy = busyAction !== null;
  const closeButton = <Button label={t('marketplace.close', '关闭')} role="secondary"
    attrs={{ 'data-marketplace-detail-close': '' }} onClick={onClose} />;

  return (
    <ContactsDialog title={row.name} description={meta || undefined} onClose={onClose}
      closeLabel={t('marketplace.close', '关闭')} initialFocus="[data-marketplace-detail-close]"
      footer={installed ? (
        <>
          {updateAvailable && <Button role="primary" label={t('marketplace.update', '更新')}
            loading={busyAction === 'update'} disabled={busy}
            attrs={{ 'data-marketplace-detail-update': '' }} onClick={onUpdate} />}
          <Button label={installed.enabled ? t('catalog.disable', '停用') : t('catalog.enable', '启用')}
            loading={busyAction === 'disable' || busyAction === 'enable'} disabled={busy}
            attrs={{ 'data-marketplace-detail-toggle': installed.enabled ? 'disable' : 'enable' }} onClick={onToggle} />
          <Button role="danger" label={t('marketplace.uninstall', '卸载')}
            loading={busyAction === 'uninstall'} disabled={busy}
            attrs={{ 'data-marketplace-detail-uninstall': '' }} onClick={onUninstall} />
          {closeButton}
        </>
      ) : (
        <>
          <Button role="primary" label={t('marketplace.install', '安装')}
            loading={busyAction === 'install'} disabled={busy}
            attrs={{ 'data-marketplace-detail-install': '' }} onClick={onInstall} />
          {closeButton}
        </>
      )}>
      <div className="marketplace-detail" data-marketplace-detail={kind}>
        {description && <p className="marketplace-detail-description">{description}</p>}
        {installed && <p className="marketplace-detail-state">
          {installationStateText(installed, updateAvailable, t)}
        </p>}
        {error && <p className="marketplace-operation-error" role="alert"
          data-marketplace-detail-error="">{error}</p>}
        {tags.length > 0 && <div className="marketplace-detail-tags">
          {tags.map(tag => <span className="marketplace-tag" key={tag}>{tag}</span>)}
        </div>}
        {does.length > 0 && (
          <section className="marketplace-detail-section">
            <h3>{t('catalog.does_title', '能做什么')}</h3>
            <ul>{does.map(item => <li key={item}>{item}</li>)}</ul>
          </section>
        )}
        <section className="marketplace-detail-section">
          <h3>{t(kind === 'skill' ? 'catalog.examples_title_skill' : 'catalog.examples_title_agent',
            kind === 'skill' ? '技能帮你做' : '智能体帮你做')}</h3>
          <ul>{examples.map(text => <li key={text}>{text}</li>)}</ul>
        </section>
        {kind === 'agent' && skills.length > 0 && (
          <section className="marketplace-detail-section">
            <h3>{t('catalog.skills_title', '会用到的技能')}</h3>
            <div className="marketplace-detail-skills">
              {skills.map(name => <span className="marketplace-tag" key={name}>{name}</span>)}
            </div>
          </section>
        )}
      </div>
    </ContactsDialog>
  );
}

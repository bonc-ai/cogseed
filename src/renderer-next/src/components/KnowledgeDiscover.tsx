import { useCallback, useEffect, useRef, useState } from 'react';
import {
  authorizeFeishuDiscover,
  buildDiscoverTopics,
  configureFeishuDiscover,
  disconnectFeishuDiscover,
  hasDiscoverData,
  importDiscoverPackage,
  listDiscover,
  openDiscoverSourceUrl,
  removeFeishuDiscover,
  selectDiscoverRows,
  selectDiscoverTopics,
  setDiscoverSubscription,
  syncFeishuDocuments,
  type DiscoverCatalogItem,
  type DiscoverSourceItem,
  type DiscoverTab,
  type DiscoverTopic,
  type DiscoverView,
} from '../api/kbDiscover';
import { readKbStatus, readKbTree } from '../api/kb';
import type { useI18n } from '../i18n';
import { ContactsDialog } from './ContactsDialog';
import { Glyph } from './Icon';
import { SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedTabs } from './SharedPageParts';

type T = ReturnType<typeof useI18n>['t'];
type Dialog =
  | { kind: 'feishuConfig' }
  | { kind: 'catalogDetail'; item: DiscoverCatalogItem }
  | { kind: 'confirm'; title: string; body: string; action: () => Promise<unknown> };

function formatDate(value?: string): string {
  if (!value) return '';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '' : date.toLocaleString();
}

function formatBytes(value: number): string {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let amount = bytes / 1024;
  let unit = 0;
  while (amount >= 1024 && unit < units.length - 1) {
    amount /= 1024;
    unit += 1;
  }
  return `${amount >= 10 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

function catalogIcon(item: DiscoverCatalogItem): string {
  if (item.origin === 'published') return 'users';
  if (item.category === '研究') return 'globe';
  if (item.category === '团队') return 'folder';
  return 'book-open';
}

function sourceVisual(source: DiscoverSourceItem): { icon: string; tone: string } {
  if (source.provider === 'feishu') return { icon: 'users', tone: 'blue' };
  if (source.provider === 'team_space') return { icon: 'folder', tone: 'violet' };
  return { icon: 'book-open', tone: 'mint' };
}

export function KnowledgeDiscover({ t, onOpenSource }: {
  t: T;
  onOpenSource: (path: string) => void;
}) {
  const [tab, setTab] = useState<DiscoverTab>('featured');
  const [view, setView] = useState<DiscoverView | null>(null);
  const [topics, setTopics] = useState<DiscoverTopic[]>([]);
  const viewRef = useRef<DiscoverView | null>(null);
  const [loading, setLoading] = useState(false);
  const [statusError, setStatusError] = useState('');
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState('');
  const busySeq = useRef(0);
  const loadSeq = useRef(0);
  const tabRef = useRef<DiscoverTab>('featured');
  const [dialog, setDialog] = useState<Dialog>();
  const [appId, setAppId] = useState('');
  const [appSecret, setAppSecret] = useState('');

  const load = useCallback(async () => {
    const seq = ++loadSeq.current;
    const requestTab = tabRef.current;
    setLoading(true);
    setStatusError('');
    setActionError('');
    try {
      const [next, tree, status] = await Promise.all([listDiscover(), readKbTree(), readKbStatus()]);
      if (seq !== loadSeq.current || tabRef.current !== requestTab) return;
      const nextTopics = buildDiscoverTopics(tree, status.files);
      viewRef.current = next;
      setView(next);
      setTopics(nextTopics);
    } catch (cause) {
      if (seq !== loadSeq.current) return;
      const message = cause instanceof Error ? cause.message : String(cause);
      if (viewRef.current) setActionError(message);
      else setStatusError(message);
    } finally {
      if (seq === loadSeq.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const run = async (name: string, action: () => Promise<string | void>) => {
    const seq = ++busySeq.current;
    setBusy(name);
    setActionError('');
    setNotice('');
    try {
      const receipt = await action();
      if (seq !== busySeq.current) return;
      setNotice(typeof receipt === 'string' ? receipt : t('rendererNext.kb.completed', '操作完成'));
      await load();
    } catch (cause) {
      if (seq !== busySeq.current) return;
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === busySeq.current) setBusy('');
    }
  };

  const runLink = async (name: string, action: () => Promise<string>) => {
    const seq = ++busySeq.current;
    setBusy(name);
    setActionError('');
    setNotice('');
    try {
      if (seq !== busySeq.current) return;
      setNotice(await action());
    } catch (cause) {
      if (seq !== busySeq.current) return;
      setActionError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === busySeq.current) setBusy('');
    }
  };

  const closeFeishuConfig = () => {
    setDialog(undefined);
    setAppId('');
    setAppSecret('');
  };

  const sourceStatusLabel = (source: DiscoverSourceItem) => source.authorization === 'active'
    ? t('kb.discover.source_status_active', '已连接')
    : source.authorization === 'expired'
      ? t('kb.discover.source_status_expired', '需要重新授权')
      : source.authorization === 'error'
        ? t('kb.discover.source_status_error', '连接异常')
        : t('kb.discover.source_status_not_connected', '未连接');

  const sourceTitle = (source: DiscoverSourceItem) => source.provider === 'official'
    ? t('kb.discover.source_official', '官方知识库')
    : source.provider === 'team_space'
      ? t('kb.discover.source_team_space', '团队空间与共享知识库')
      : source.title;

  const originLabel = (item: DiscoverCatalogItem) => item.origin === 'published'
    ? t('kb.discover.source_published', '已发布知识库')
    : t('kb.discover.source_official', '官方知识库');

  const tabTitle = tab === 'featured'
    ? t('kb.discover.tab_featured', '精选专题')
    : tab === 'public'
      ? t('kb.discover.tab_public', '公共广场')
      : t('kb.discover.tab_external', '外部来源');

  const tabDescription = tab === 'featured'
    ? t('kb.discover.featured_subtitle', '从已整理的真实资料中发现可复用专题')
    : tab === 'public'
      ? t('kb.discover.public_real_subtitle', '真实公共知识按同一卡片结构展示')
      : t('kb.discover.external_subtitle', '统一连接飞书、网页和团队资料来源');

  const catalogCard = (item: DiscoverCatalogItem) => {
    const icon = catalogIcon(item);
    const isPublic = tab === 'public';
    const tone = item.origin === 'published' ? 'violet' : item.category === '研究' ? 'blue' : 'mint';
    return <article key={item.id} className={`kb-discover-card is-${item.origin}`} data-discover-card={item.id}>
      <header className="kb-discover-card-head">
        <span className={`kb-discover-icon is-${tone}`}>
          <Glyph name={icon} />
        </span>
        <span className="kb-discover-card-origin">{originLabel(item)}</span>
        <span className={`kb-discover-save-state${item.saved ? ' is-saved' : ''}`}>
          <Glyph name="star" />
          {item.saved ? t('kb.discover.saved', '已收藏') : t('kb.discover.not_saved', '未收藏')}
        </span>
      </header>
      <div className="kb-discover-card-body">
        <h3 className="kb-discover-card-title">{item.title}</h3>
        <p className="kb-discover-card-description">{item.description || t('kb.discover.no_description', '暂未填写简介')}</p>
        <dl className="kb-discover-facts">
          <div><dt>{t('kb.discover.material_source', '资料来源')}</dt><dd>{item.publisher}</dd></div>
          <div><dt>{t('kb.discover.category_label', '分类')}</dt><dd>{item.category}</dd></div>
          <div><dt>{t('kb.discover.material_count_label', '资料数')}</dt><dd>{t('kb.discover.material_count', '{count} 份资料', { count: item.sourceCount })}</dd></div>
          <div><dt>{t('kb.discover.updated_label', '更新时间')}</dt><dd>{formatDate(item.updatedAt) || t('kb.discover.time_unknown', '时间未知')}</dd></div>
        </dl>
        {item.tags.length > 0 && <div className="kb-discover-tags">
          {item.tags.map(tag => <span key={tag}>{tag}</span>)}
        </div>}
      </div>
      <footer className="kb-discover-card-actions">
        {item.importable && <SharedButton size="sm" role={item.imported ? 'secondary' : 'primary'}
          label={item.updateAvailable || item.imported
            ? t('kb.discover.update_package', '更新知识包')
            : t('kb.discover.import_package', '导入知识包')}
          disabled={item.imported && !item.updateAvailable || busy === `import:${item.id}`}
          attrs={{ 'data-discover-catalog-import': item.id }}
          onClick={() => void run(`import:${item.id}`, async () => {
            const receipt = await importDiscoverPackage(item.id);
            return t('kb.discover.imported_counts', '导入 {imported} · 更新 {updated} · 跳过 {skipped}', {
              imported: receipt.imported || 0, updated: receipt.updated || 0, skipped: receipt.skipped || 0,
            });
          })} />}
        <SharedButton size="sm" role="ghost"
          label={item.saved ? t('kb.discover.saved', '已收藏') : t('kb.discover.save', '收藏')}
          disabled={busy === `save:${item.id}`}
          attrs={{ 'data-discover-catalog-save': item.id }}
          onClick={() => void run(`save:${item.id}`, async () => {
            await setDiscoverSubscription(item.id, !item.saved);
          })} />
        <SharedButton size="sm" role="ghost" iconEnd="arrow-right"
          label={t('kb.discover.view_collection', '查看')}
          attrs={{ 'data-discover-catalog-view': item.id }}
          onClick={() => setDialog({ kind: 'catalogDetail', item })} />
        {isPublic && item.url && <>
          <SharedButton size="sm" role="ghost" icon="external"
            label={t('kb.discover.open_source_link', '打开来源')}
            disabled={busy === `open:${item.id}`}
            attrs={{ 'data-discover-open-url': item.id }}
            onClick={() => void runLink(`open:${item.id}`, async () => {
              await openDiscoverSourceUrl(item.url!);
              return t('kb.discover.source_opened', '已在浏览器打开来源');
            })} />
          <SharedButton size="sm" role="ghost" icon="copy"
            label={t('kb.discover.copy_link', '复制链接')}
            disabled={busy === `copy:${item.id}`}
            attrs={{ 'data-discover-copy-url': item.id }}
            onClick={() => void runLink(`copy:${item.id}`, async () => {
              await navigator.clipboard.writeText(item.url!);
              return t('kb.discover.link_copied', '链接已复制');
            })} />
        </>}
      </footer>
    </article>;
  };

  const personalTopics = (rows: DiscoverTopic[]) => {
    if (!rows.length) {
      return <div className="kb-discover-state" data-discover-personal-empty="true">
        <SharedEmptyState icon="folder" title={t('kb.discover.no_topics', '还没有可展示的真实专题')} />
        <p className="kb-discover-empty-detail">{t('kb.discover.no_topics_detail', '导入资料并按文件夹整理后，这里会自动形成可复用专题。')}</p>
        <SharedButton role="secondary" label={t('kb.discover.open_library', '前往知识库')}
          attrs={{ 'data-discover-open-library': true }} onClick={() => onOpenSource('')} />
      </div>;
    }
    return <div className="kb-discover-personal-list" data-discover-personal-topics="true">
      {rows.slice(0, 4).map(topic => {
        const latest = topic.files[0];
        return <article key={topic.name} className="kb-discover-personal-topic" data-discover-topic={topic.name}>
          <span className="kb-discover-icon is-mint"><Glyph name="folder" /></span>
          <span className="kb-discover-personal-topic-main">
            <strong>{topic.name}</strong>
            <small>{t('kb.discover.topic_meta', '{files} 个资料 · {ready} 个可检索 · {size}', {
              files: topic.sourceCount, ready: topic.readyCount, size: formatBytes(topic.bytes),
            })}</small>
          </span>
          <em>{t('kb.discover.updated_at', '更新于 {time}', { time: formatDate(new Date(topic.newest * 1000).toISOString()) || t('kb.discover.time_unknown', '时间未知') })}</em>
          <SharedButton iconOnly icon="arrow-right" label={t('kb.discover.view_sources', '查看资料')}
            attrs={{ 'data-discover-topic-source': latest?.path || '' }}
            onClick={() => onOpenSource(latest?.path || '')} />
        </article>;
      })}
    </div>;
  };

  const sourceCard = (source: DiscoverSourceItem) => {
    const visual = sourceVisual(source);
    const feishu = source.id === 'feishu';
    return <article key={source.id} className={`kb-discover-source-card is-${visual.tone}`} data-discover-source={source.id}>
      <header className="kb-discover-source-head">
        <span className={`kb-discover-icon is-${visual.tone}`}><Glyph name={visual.icon} /></span>
        <span className={`kb-discover-status is-${source.authorization}`}>
          <Glyph name={source.authorization === 'active' ? 'check-circle' : 'warning'} />
          {sourceStatusLabel(source)}
        </span>
      </header>
      <div className="kb-discover-source-body">
        <h3 className="kb-discover-card-title">{sourceTitle(source)}</h3>
        <p className="kb-discover-card-description">{source.description}</p>
        <dl className="kb-discover-facts">
          <div><dt>{t('kb.discover.source_scope', '资料范围')}</dt><dd>{source.scopeLabel}</dd></div>
          <div><dt>{t('kb.discover.source_owner', '维护方')}</dt><dd>{source.ownerLabel}</dd></div>
          <div><dt>{t('kb.discover.material_count_label', '资料数')}</dt><dd>{t('kb.discover.included_material_count', '{count} 份已纳入资料', { count: source.sourceCount })}</dd></div>
          <div><dt>{t('kb.discover.updated_label', '更新时间')}</dt><dd>{formatDate(source.updatedAt) || t('kb.discover.time_unknown', '时间未知')}</dd></div>
        </dl>
        {source.error && <p className="kb-discover-source-error" role="alert">{source.error}</p>}
      </div>
      {source.documents.length > 0 && <div className="kb-discover-source-documents">
        <strong>{t('kb.discover.feishu_imported_documents', '已导入文档')}</strong>
        <ul>
          {source.documents.map(document => <li key={document.path}>
            <SharedButton role="ghost" size="sm" label={document.title || document.path}
              onClick={() => onOpenSource(document.path)} />
          </li>)}
        </ul>
      </div>}
      <footer className="kb-discover-card-actions">
        <span>{t('kb.discover.included_material_count', '{count} 份已纳入资料', { count: source.sourceCount })}</span>
        {feishu && <div className="kb-discover-source-actions">
          {source.authorization !== 'active' && <SharedButton role="primary" size="sm"
            label={source.configured ? t('kb.discover.connect', '连接飞书') : t('kb.discover.configure_feishu', '配置飞书')}
            disabled={Boolean(busy)}
            onClick={() => source.configured
              ? void run('authorize', async () => {
                await authorizeFeishuDiscover();
              })
              : setDialog({ kind: 'feishuConfig' })} />}
          {source.authorization === 'active' && <>
            <SharedButton size="sm" role="secondary"
              label={t('kb.discover.sync', '同步全部')}
              loading={busy === 'sync'}
              disabled={Boolean(busy)}
              onClick={() => void run('sync', async () => {
                const receipt = await syncFeishuDocuments();
                return t('kb.discover.synced_counts', '导入 {imported} · 更新 {updated} · 跳过 {skipped}', receipt);
              })} />
            <div className="kb-discover-source-danger">
              <SharedButton size="sm" role="secondary"
                label={t('kb.discover.disconnect', '断开连接')}
                disabled={Boolean(busy)}
                onClick={() => setDialog({
                  kind: 'confirm',
                  title: t('kb.discover.disconnect_title', '断开飞书连接'),
                  body: t('kb.discover.disconnect_confirm', '导入的资料会保留，但后续无法继续同步。'),
                  action: disconnectFeishuDiscover,
                })} />
              <SharedButton size="sm" role="ghost"
                label={t('kb.discover.remove', '移除来源')}
                disabled={Boolean(busy)}
                onClick={() => setDialog({
                  kind: 'confirm',
                  title: t('kb.discover.remove_title', '移除飞书来源'),
                  body: t('kb.discover.remove_confirm', '将清除授权配置；已导入资料会保留。'),
                  action: removeFeishuDiscover,
                })} />
            </div>
          </>}
        </div>}
        {!feishu && <span className="kb-discover-source-state">
          <Glyph name="activity" />
          {t('kb.discover.view_status', '查看状态')}
        </span>}
      </footer>
    </article>;
  };

  const featuredContent = (data: DiscoverView) => {
    const officialRows = selectDiscoverRows(data, 'featured', query) as DiscoverCatalogItem[];
    const topicRows = selectDiscoverTopics(topics, query);
    return <>
      <section className="kb-discover-summary" data-discover-summary="true">
        <span className="kb-discover-summary-icon"><Glyph name="sparkles" /></span>
        <div>
          <span className="kb-discover-summary-eyebrow">{t('kb.discover.featured_eyebrow', '官方与个人知识库')}</span>
          <h3 className="kb-discover-summary-title">{t('kb.discover.featured_lead_title', '把成熟经验带进你的知识库')}</h3>
          <p>{t('kb.discover.featured_lead_detail', '官方知识包与已导入资料分别管理，并且都可追溯到真实来源。')}</p>
        </div>
        <div className="kb-discover-summary-stat">
          <strong>{data.featured.length}</strong>
          <span>{t('kb.discover.discoverable_libraries', '可发现资料库')}</span>
        </div>
      </section>
      <section className="kb-discover-section" data-discover-section="official">
        <div className="kb-discover-section-head">
          <div>
            <h3>{t('kb.discover.official_featured', '官方精选')}</h3>
            <p>{t('kb.discover.official_featured_detail', '随产品发布、带版本和资料清单的正式知识包。')}</p>
          </div>
        </div>
        {officialRows.length
          ? <div className="kb-discover-grid" data-discover-catalog-grid="official">{officialRows.map(catalogCard)}</div>
          : <div className="kb-discover-state"><SharedEmptyState icon="book-open" title={t('kb.discover.no_official_packages', '暂无可用的官方知识包')} /></div>}
      </section>
      <section className="kb-discover-section" data-discover-section="my-topics">
        <div className="kb-discover-section-head">
          <div>
            <h3>{t('kb.discover.my_topics', '我的专题')}</h3>
            <p>{t('kb.discover.my_topics_detail', '从已导入资料自动归纳，和外部专题分开管理。')}</p>
          </div>
        </div>
        {personalTopics(topicRows)}
      </section>
    </>;
  };

  const tabContent = () => {
    if (loading) return <div key={tab} className="kb-discover-state" role="status" data-kb-discover-status="loading">
      <SharedEmptyState icon="loader" title={t('kb.discover.loading', '正在读取知识库发现…')} />
    </div>;
    if (statusError) return <div key={tab} className="kb-discover-state is-error" role="alert" data-kb-discover-status="error">
      <SharedEmptyState icon="warning" title={t('kb.discover.load_failed', '加载失败')} />
      <p className="kb-discover-state-detail">{statusError}</p>
      <SharedButton role="secondary" label={t('common.retry', '重试')} onClick={() => void load()} />
    </div>;
    if (!view) return null;
    if (tab === 'featured') return <div key={tab} data-kb-discover-content={tab}>{featuredContent(view)}</div>;
    const rows = selectDiscoverRows(view, tab, query);
    if (!rows.length) return <div key={tab} className="kb-discover-state" data-kb-discover-status="empty">
      <SharedEmptyState icon={tab === 'public' ? 'globe' : 'folder'}
        title={tab === 'public'
          ? t('kb.discover.no_public', '暂无公开知识库')
          : t('kb.discover.no_available_sources', '暂无可用资料来源')} />
    </div>;
    return <div key={tab} className="kb-discover-grid" data-kb-discover-content={tab}>
      {tab === 'sources' ? (rows as DiscoverSourceItem[]).map(sourceCard) : (rows as DiscoverCatalogItem[]).map(catalogCard)}
    </div>;
  };

  return <div className="kb-discover">
    <header className="kb-discover-page-head" data-kb-discover-page-head="true">
      <div>
        <h2 data-kb-discover-title="true">{tabTitle}</h2>
        <p>{tabDescription}</p>
      </div>
      <SharedButton icon="refresh" label={t('kb.discover.refresh_real_data', '刷新真实数据')}
        disabled={loading || !hasDiscoverData(view, topics)}
        attrs={{ 'data-kb-discover-refresh': true }} onClick={() => void load()} />
    </header>
    <SharedTabs label={t('kb.discover.tab_label', '知识库发现分类')} value={tab}
      onChange={next => { const nextTab = next as DiscoverTab; tabRef.current = nextTab; setTab(nextTab); setQuery(''); }}
      className="kb-discover-tabs"
      items={[
        { value: 'featured', label: t('kb.discover.tab_featured', '精选专题') },
        { value: 'public', label: t('kb.discover.tab_public', '公共广场') },
        { value: 'sources', label: t('kb.discover.tab_external', '外部来源') },
      ]} />
    <div className="kb-discover-toolbar">
      <SharedField id="kb-discover-query" type="search" ariaLabel={t('kb.discover.search', '搜索发现内容')}
        value={query} onChange={setQuery} placeholder={t('kb.discover.search_placeholder', '搜索资料、知识包或来源…')} />
    </div>
    {notice && <p className="kb-discover-receipt" role="status">{notice}</p>}
    {actionError && <p className="kb-discover-action-error" role="alert">{actionError}</p>}
    {tabContent()}
    {dialog?.kind === 'feishuConfig' && <ContactsDialog title={t('kb.discover.configure_feishu', '配置飞书')}
      initialFocus="#kb-feishu-app-id" onClose={closeFeishuConfig}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')} onClick={closeFeishuConfig} />
        <SharedButton role="primary" label={t('kb.discover.save_authorize', '保存并授权')} disabled={!appId.trim() || !appSecret.trim() || busy === 'authorize'}
          onClick={() => void run('authorize', async () => {
            await configureFeishuDiscover({ appId: appId.trim(), appSecret: appSecret.trim() });
            await authorizeFeishuDiscover();
            closeFeishuConfig();
            return t('kb.discover.authorize_started', '已开始飞书授权');
          })} />
      </>}>
      <label htmlFor="kb-feishu-app-id">{t('kb.discover.app_id', 'App ID')}</label>
      <SharedField id="kb-feishu-app-id" ariaLabel={t('kb.discover.app_id', 'App ID')} value={appId} onChange={setAppId} />
      <label htmlFor="kb-feishu-app-secret">{t('kb.discover.app_secret', 'App Secret')}</label>
      <SharedField id="kb-feishu-app-secret" ariaLabel={t('kb.discover.app_secret', 'App Secret')} type="password" value={appSecret} onChange={setAppSecret} />
    </ContactsDialog>}
    {dialog?.kind === 'catalogDetail' && <ContactsDialog title={dialog.item.title}
      initialFocus="[data-kb-discover-detail-close]"
      onClose={() => setDialog(undefined)}
      footer={<SharedButton role="secondary" label={t('common.close', '关闭')}
        attrs={{ 'data-kb-discover-detail-close': true }} onClick={() => setDialog(undefined)} />}>
      <dl className="kb-discover-facts">
        <div><dt>{t('kb.discover.material_source', '资料来源')}</dt><dd>{dialog.item.publisher}</dd></div>
        <div><dt>{t('kb.discover.category_label', '分类')}</dt><dd>{dialog.item.category}</dd></div>
        <div><dt>{t('kb.discover.material_count_label', '资料数')}</dt><dd>{t('kb.discover.material_count', '{count} 份资料', { count: dialog.item.sourceCount })}</dd></div>
        <div><dt>{t('kb.discover.updated_label', '更新时间')}</dt><dd>{formatDate(dialog.item.updatedAt) || t('kb.discover.time_unknown', '时间未知')}</dd></div>
      </dl>
      <p className="kb-discover-card-description">{dialog.item.description || t('kb.discover.no_description', '暂未填写简介')}</p>
    </ContactsDialog>}
    {dialog?.kind === 'confirm' && <ContactsDialog alert title={dialog.title}
      description={dialog.body} initialFocus="[data-kb-discover-cancel]"
      onClose={() => setDialog(undefined)}
      footer={<>
        <SharedButton role="secondary" label={t('common.cancel', '取消')} attrs={{ 'data-kb-discover-cancel': true }}
          onClick={() => setDialog(undefined)} />
        <SharedButton role="danger" label={t('common.confirm', '确认')} disabled={Boolean(busy)}
          onClick={() => void run('confirm', async () => {
            await dialog.action();
            setDialog(undefined);
          })} />
      </>}>{null}</ContactsDialog>}
  </div>;
}

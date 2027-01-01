import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { parseContactPhone } from '../../../shared/contact-phone';
import {
  acceptContactRequest, listContactRequests, listContacts, lookupContactPhone, readContactHistory,
  rejectContactRequest, removeContact, requestContact, setContactDefaultScope,
  type ContactHistoryEntry, type ContactRecord, type ContactRequest,
} from '../api/contacts';
import { listAgents, type AgentSummary } from '../api/agents';
import { listSpaces, type SpaceItem } from '../api/spaces';
import { ContactsDialog } from './ContactsDialog';
import { ContactStartDialog } from './ContactStartDialog';
import { ContactConversationWorkspace } from './ContactConversationWorkspace';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { ReceptionInbox } from './ReceptionInbox';
import { Button, SharedButton, SharedField } from './SharedFormControls';
import { SharedEmptyState, SharedModuleHeader, SharedSegments, SharedTabs } from './SharedPageParts';
import './contacts-page.css';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error';
type ContactsTab = 'contacts' | 'requests';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function lookupFailureMessage(t: T, code?: string) {
  switch (code) {
    case 'INVALID_PHONE': return t('contacts.lookup_invalid_phone', '请输入有效的手机号码。');
    case 'HUB_NOT_CONFIGURED':
    case 'HUB_AUTH_REQUIRED': return t('contacts.lookup_sign_in', '请先登录 CogSeed 再查找联系人。');
    case 'LOOKUP_QUOTA_EXCEEDED': return t('contacts.lookup_quota_exceeded', '今日查找次数已用完，请明天再试。');
    case 'CLIENT_UPGRADE_REQUIRED': return t('contacts.lookup_upgrade', '请更新客户端后再查找联系人。');
    default: return t('contacts.lookup_failed', '查找失败，请稍后重试。');
  }
}

function timeLabel(value?: string): string {
  if (!value) return '';
  const at = Date.parse(value);
  return Number.isFinite(at) ? new Date(at).toLocaleString() : value;
}

function contactStateLabel(contact: ContactRecord, t: T): string {
  if (contact.online === true) return t('contacts.online', '在线');
  if (contact.online === false) return t('contacts.offline', '离线');
  return t('rendererNext.contacts.unknownOnline', '状态未知');
}

function requestStateLabel(request: ContactRequest, t: T): string {
  if (request.state === 'expired') {
    return request.direction === 'out'
      ? t('contacts.state.expired_out', '对方未响应')
      : t('contacts.state.expired_in', '请求已过期');
  }
  return t(`contacts.state.${request.state}`, request.state);
}

function requestPeer(request: ContactRequest, t: T): string {
  return request.peerName || request.phoneMasked || t('contacts.unknown_peer', '未知联系人');
}

export function ContactsPage({ t, accountGeneration }: {
  t: T;
  accountGeneration: { current: number };
}) {
  const [tab, setTab] = useState<ContactsTab>('contacts');
  const [contacts, setContacts] = useState<ContactRecord[]>([]);
  const [contactState, setContactState] = useState<LoadState>('loading');
  const [contactError, setContactError] = useState('');
  const [requests, setRequests] = useState<ContactRequest[]>([]);
  const [requestState, setRequestState] = useState<LoadState>('loading');
  const [requestError, setRequestError] = useState('');
  const [keyword, setKeyword] = useState('');
  const [onlineOnly, setOnlineOnly] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [history, setHistory] = useState<ContactHistoryEntry[]>([]);
  const [historyState, setHistoryState] = useState<LoadState>('loading');
  const [historyError, setHistoryError] = useState('');
  const [addOpen, setAddOpen] = useState(false);
  const [addPhone, setAddPhone] = useState('');
  const [addLookup, setAddLookup] = useState<{ phone: string; registered: boolean; discoverable: boolean; is_contact: boolean } | null>(null);
  const [addLookupState, setAddLookupState] = useState<'idle' | 'looking' | 'failed'>('idle');
  const [addRequestState, setAddRequestState] = useState<'idle' | 'sending' | 'failed'>('idle');
  const [addError, setAddError] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<ContactRecord | null>(null);
  const [deleteState, setDeleteState] = useState<'idle' | 'deleting' | 'failed'>('idle');
  const [deleteError, setDeleteError] = useState('');
  const [requestBusy, setRequestBusy] = useState<Set<string>>(new Set());
  const [requestActionError, setRequestActionError] = useState('');
  const [scopeAgents, setScopeAgents] = useState<AgentSummary[]>([]);
  const [scopeSpaces, setScopeSpaces] = useState<SpaceItem[]>([]);
  const [scopeState, setScopeState] = useState<LoadState>('loading');
  const [scopeError, setScopeError] = useState('');
  const [scopeBusy, setScopeBusy] = useState<'agent' | 'workspace' | null>(null);
  const [scopeSaveError, setScopeSaveError] = useState('');
  const [startContact, setStartContact] = useState<ContactRecord | null>(null);
  const [workspace, setWorkspace] = useState<{ contact: ContactRecord; conversationId: string | null } | null>(null);
  const addOperation = useRef(0);
  const lookupLock = useRef<number | null>(null);
  const addRequestLock = useRef(false);
  const requestLocks = useRef(new Set<string>());
  const deleteLock = useRef(false);
  const scopeLock = useRef(false);
  const scopeRequest = useRef(0);
  const listRequest = useRef(0);
  const requestRequest = useRef(0);
  const historyRequest = useRef(0);
  const selectedRef = useRef<string | null>(null);
  const focusAfterBack = useRef<string | null>(null);
  const listPane = useRef<HTMLElement>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const mounted = useRef(true);
  selectedRef.current = selectedId;

  const loadContacts = useCallback(async () => {
    const request = ++listRequest.current;
    const account = accountGeneration.current;
    setContactState('loading');
    setContactError('');
    try {
      const next = await listContacts();
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setContacts(next);
      setContactState('ready');
      setSelectedId(current => current && next.some(contact => contact.userId === current) ? current : null);
    } catch (cause) {
      if (!mounted.current || request !== listRequest.current || account !== accountGeneration.current) return;
      setContacts([]);
      setContactError(errorText(cause));
      setContactState('error');
    }
  }, [accountGeneration]);

  const loadRequests = useCallback(async () => {
    const request = ++requestRequest.current;
    const account = accountGeneration.current;
    setRequestState('loading');
    setRequestError('');
    try {
      const next = await listContactRequests();
      if (!mounted.current || request !== requestRequest.current || account !== accountGeneration.current) return;
      setRequests(next);
      setRequestState('ready');
    } catch (cause) {
      if (!mounted.current || request !== requestRequest.current || account !== accountGeneration.current) return;
      setRequests([]);
      setRequestError(errorText(cause));
      setRequestState('error');
    }
  }, [accountGeneration]);

  useEffect(() => {
    mounted.current = true;
    void loadContacts();
    void loadRequests();
    return () => {
      mounted.current = false;
      listRequest.current += 1;
      requestRequest.current += 1;
      historyRequest.current += 1;
    };
  }, [accountGeneration, loadContacts, loadRequests]);

  useLayoutEffect(() => {
    if (selectedId && tab === 'contacts') {
      // Focus the detail heading as soon as the selected detail is painted.
      detailTitle.current?.focus();
    }
    if (selectedId || !focusAfterBack.current) return;
    const id = focusAfterBack.current;
    focusAfterBack.current = null;
    const rows = Array.from(listPane.current?.querySelectorAll<HTMLElement>('[data-contact-id]') ?? []);
    rows.find(row => row.dataset.contactId === id)?.focus();
  }, [selectedId, tab]);

  const selectContact = useCallback((contact: ContactRecord) => {
    selectedRef.current = contact.userId;
    setSelectedId(contact.userId);
    setHistory([]);
    setHistoryState('loading');
    setHistoryError('');
    const request = ++historyRequest.current;
    const account = accountGeneration.current;
    void (async () => {
      try {
        const next = await readContactHistory(contact.userId);
        if (!mounted.current || request !== historyRequest.current || account !== accountGeneration.current
          || selectedRef.current !== contact.userId) return;
        setHistory(next);
        setHistoryState('ready');
      } catch (cause) {
        if (!mounted.current || request !== historyRequest.current || account !== accountGeneration.current
          || selectedRef.current !== contact.userId) return;
        setHistory([]);
        setHistoryError(errorText(cause));
        setHistoryState('error');
      }
    })();
  }, [accountGeneration]);

  const retryHistory = useCallback(() => {
    const contact = contacts.find(row => row.userId === selectedId);
    if (contact) selectContact(contact);
  }, [contacts, selectContact, selectedId]);

  const refresh = useCallback(() => {
    void loadContacts();
    void loadRequests();
    if (selectedId) {
      const contact = contacts.find(row => row.userId === selectedId);
      if (contact) selectContact(contact);
    }
  }, [contacts, loadContacts, loadRequests, selectContact, selectedId]);

  const loadScopeOptions = useCallback(async () => {
    const request = ++scopeRequest.current;
    const account = accountGeneration.current;
    setScopeState('loading');
    setScopeError('');
    try {
      const [agents, spaces] = await Promise.all([listAgents(), listSpaces()]);
      if (!mounted.current || request !== scopeRequest.current || account !== accountGeneration.current) return;
      setScopeAgents(agents);
      setScopeSpaces(spaces);
      setScopeState('ready');
    } catch (cause) {
      if (!mounted.current || request !== scopeRequest.current || account !== accountGeneration.current) return;
      setScopeAgents([]);
      setScopeSpaces([]);
      setScopeError(errorText(cause));
      setScopeState('error');
    }
  }, [accountGeneration]);

  const scopeLoadedFor = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedId) return;
    if (scopeLoadedFor.current === selectedId) return;
    scopeLoadedFor.current = selectedId;
    void loadScopeOptions();
  }, [selectedId, loadScopeOptions]);

  const resetAdd = useCallback(() => {
    addOperation.current += 1;
    lookupLock.current = null;
    setAddOpen(false);
    setAddPhone('');
    setAddLookup(null);
    setAddLookupState('idle');
    setAddRequestState('idle');
    setAddError('');
  }, []);

  const closeAdd = useCallback(() => {
    if (!addRequestLock.current) resetAdd();
  }, [resetAdd]);

  const lookupPhone = useCallback(async () => {
    if (lookupLock.current !== null || addRequestLock.current) return;
    const phone = addPhone.trim();
    if (!phone) { setAddError(t('contacts.add_prompt', '输入对方手机号')); return; }
    if (!parseContactPhone(phone)) {
      setAddError(lookupFailureMessage(t, 'INVALID_PHONE'));
      return;
    }
    const operation = ++addOperation.current;
    lookupLock.current = operation;
    const account = accountGeneration.current;
    setAddLookupState('looking');
    setAddLookup(null);
    setAddError('');
    try {
      const result = await lookupContactPhone(phone);
      if (!mounted.current || operation !== addOperation.current || account !== accountGeneration.current) return;
      setAddLookup({ ...result, phone });
      setAddLookupState('idle');
      if (!result.registered) setAddError(t('contacts.not_registered', '该手机号还没有注册 CogSeed。'));
      else if (result.is_contact) setAddError(t('contacts.already_contact', '你们已经是联系人了。'));
      else if (!result.discoverable) setAddError(t('contacts.not_discoverable', '对方不接受新的联系人申请。'));
    } catch (cause) {
      if (!mounted.current || operation !== addOperation.current || account !== accountGeneration.current) return;
      const code = (cause as { code?: string }).code;
      setAddLookupState('failed');
      setAddError(lookupFailureMessage(t, code));
    } finally {
      if (lookupLock.current === operation) lookupLock.current = null;
    }
  }, [accountGeneration, addPhone, t]);

  const sendAddRequest = useCallback(async () => {
    if (!addLookup || addLookup.phone !== addPhone.trim() || !addLookup.registered || addLookup.is_contact || !addLookup.discoverable) return;
    if (addRequestLock.current || addRequestState === 'sending') return;
    addRequestLock.current = true;
    const operation = addOperation.current;
    const account = accountGeneration.current;
    setAddRequestState('sending');
    setAddError('');
    try {
      const created = await requestContact(addLookup.phone);
      if (!mounted.current || operation !== addOperation.current || account !== accountGeneration.current) return;
      if (!created || !created.id) {
        setAddRequestState('failed');
        setAddError(t('contacts.request_failed', '发起申请失败，请稍后重试。'));
        return;
      }
      await Promise.all([loadContacts(), loadRequests()]);
      if (!mounted.current || operation !== addOperation.current || account !== accountGeneration.current) return;
      resetAdd();
    } catch (cause) {
      if (!mounted.current || operation !== addOperation.current || account !== accountGeneration.current) return;
      const code = (cause as { code?: string }).code;
      const messages: Record<string, string> = {
        NOT_REGISTERED: t('contacts.not_registered', '该手机号还没有注册 CogSeed。'),
        ALREADY_CONTACT: t('contacts.already_contact', '你们已经是联系人了。'),
        NOT_DISCOVERABLE: t('contacts.not_discoverable', '对方不接受新的联系人申请。'),
        SELF_REQUEST: t('contacts.not_discoverable', '对方不接受新的联系人申请。'),
      };
      setAddRequestState('failed');
      setAddError((code && messages[code]) || (cause instanceof Error ? cause.message : t('contacts.request_failed', '发起申请失败，请稍后重试。')));
    } finally {
      addRequestLock.current = false;
    }
  }, [accountGeneration, addLookup, addPhone, addRequestState, loadContacts, loadRequests, resetAdd, t]);

  const decideRequest = useCallback(async (request: ContactRequest, decision: 'accept' | 'reject') => {
    if (request.direction !== 'in' || request.state !== 'pending' || requestLocks.current.has(request.id)) return;
    requestLocks.current.add(request.id);
    const account = accountGeneration.current;
    setRequestBusy(current => new Set(current).add(request.id));
    setRequestActionError('');
    try {
      const result = decision === 'accept' ? await acceptContactRequest(request.id) : await rejectContactRequest(request.id);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!result || result.id !== request.id || result.state !== (decision === 'accept' ? 'accepted' : 'rejected')) {
        setRequestActionError(t('rendererNext.contacts.requestActionFailed', '宿主未确认这次申请处理。'));
        return;
      }
      await Promise.all([loadRequests(), loadContacts()]);
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) setRequestActionError(errorText(cause));
    } finally {
      requestLocks.current.delete(request.id);
      if (mounted.current && account === accountGeneration.current) {
        setRequestBusy(current => { const next = new Set(current); next.delete(request.id); return next; });
      }
    }
  }, [accountGeneration, loadContacts, loadRequests, t]);

  const openDelete = useCallback((contact: ContactRecord) => {
    setDeleteTarget(contact);
    setDeleteState('idle');
    setDeleteError('');
  }, []);

  const cancelDelete = useCallback(() => {
    if (deleteLock.current) return;
    setDeleteTarget(null);
    setDeleteState('idle');
    setDeleteError('');
  }, []);

  const confirmDelete = useCallback(async () => {
    if (!deleteTarget || deleteLock.current) return;
    deleteLock.current = true;
    const target = deleteTarget;
    const account = accountGeneration.current;
    setDeleteState('deleting');
    setDeleteError('');
    try {
      const result = await removeContact(target.userId);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (!result || result.removed !== true) {
        setDeleteState('failed');
        setDeleteError(t('rendererNext.contacts.removeFailed', '宿主未确认删除，联系人仍然保留。'));
        return;
      }
      if (selectedRef.current === target.userId) {
        selectedRef.current = null;
        historyRequest.current += 1;
        setSelectedId(null);
        setHistory([]);
      }
      setDeleteTarget(null);
      await Promise.all([loadContacts(), loadRequests()]);
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setDeleteState('failed');
        setDeleteError(errorText(cause));
      }
    } finally {
      deleteLock.current = false;
    }
  }, [accountGeneration, deleteTarget, loadContacts, loadRequests, t]);

  const saveScope = useCallback(async (kind: 'agent' | 'workspace', value: string) => {
    const contact = contacts.find(row => row.userId === selectedRef.current);
    if (!contact || scopeLock.current) return;
    scopeLock.current = true;
    const account = accountGeneration.current;
    const userId = contact.userId;
    setScopeBusy(kind);
    setScopeSaveError('');
    try {
      const updated = await setContactDefaultScope(userId, kind === 'agent' ? { agentId: value } : { workspace: value });
      if (!mounted.current || account !== accountGeneration.current || selectedRef.current !== userId) return;
      if (!updated || updated.userId !== userId) {
        setScopeSaveError(t('rendererNext.contacts.scopeSaveFailed', '宿主未确认默认接待设置。'));
        return;
      }
      // The host readback is authoritative; do not manufacture local success.
      await loadContacts();
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current && selectedRef.current === userId) setScopeSaveError(errorText(cause));
    } finally {
      scopeLock.current = false;
      if (mounted.current && account === accountGeneration.current) setScopeBusy(null);
    }
  }, [accountGeneration, contacts, loadContacts, t]);

  const visible = contacts
    .filter(contact => !onlineOnly || contact.online === true)
    .filter(contact => !keyword.trim() || contact.name.toLocaleLowerCase().includes(keyword.trim().toLocaleLowerCase()));
  const onlineCount = contacts.filter(contact => contact.online === true).length;
  const selected = tab === 'contacts' ? contacts.find(contact => contact.userId === selectedId) : undefined;
  // The directory can refresh while the composer is open. Resolve presentation
  // by peer id, keeping the workspace key (and therefore its draft) unchanged.
  const activePeer = workspace && contacts.find(row => row.userId === workspace.contact.userId);
  const pendingCount = requests.filter(request => request.state === 'pending').length;
  const incoming = requests.filter(request => request.direction === 'in');
  const outgoing = requests.filter(request => request.direction === 'out');

  const title = t('sidebar.contacts', '通讯录');
  const searchLabel = t('contacts.search_placeholder', '搜索联系人');
  const clearDetail = (restoreFocus = false) => {
    if (restoreFocus) focusAfterBack.current = selectedId;
    historyRequest.current += 1;
    selectedRef.current = null;
    setSelectedId(null);
    setHistory([]);
  };

  return (
    <section className={`module-page contacts-page${selected ? ' has-detail' : ''}`} data-contacts-page aria-labelledby="contacts-page-title">
      <SharedModuleHeader
        title={title}
        titleId="contacts-page-title"
        tabs={!workspace ? <SharedTabs className="contacts-tabs" label={title} value={tab} onChange={setTab} items={[
          { value: 'contacts', label: t('contacts.tab.contacts', '联系人'), count: contacts.length,
            attrs: { id: 'bot-contacts-tab-contacts', 'aria-controls': 'bot-contacts-panel', 'data-contacts-tab': 'contacts' } },
          { value: 'requests', label: t('contacts.tab.requests', '新的联系人'), count: pendingCount,
            attrs: { id: 'bot-contacts-tab-requests', 'aria-controls': 'bot-contacts-panel', 'data-contacts-tab': 'requests' } },
        ]} /> : undefined}
        actions={<>
          <SharedButton size="sm" role="primary" label={t('contacts.add', '添加联系人')} icon="plus"
            attrs={{ 'data-contacts-add': true }} onClick={() => setAddOpen(true)} />
          <SharedButton size="sm" iconOnly icon="refresh" label={t('rendererNext.refreshContacts', '刷新通讯录')}
            attrs={{ 'data-contacts-refresh': true }} onClick={refresh} />
        </>}
      />

      <div className="contacts-body">
      <ReceptionInbox t={t} accountGeneration={accountGeneration} />
      {workspace ? (
        <ContactConversationWorkspace key={`${workspace.contact.userId}:${workspace.conversationId ?? 'new'}`} contact={activePeer ?? workspace.contact}
          initialConversationId={workspace.conversationId} t={t} accountGeneration={accountGeneration}
          onBack={() => {
            const id = workspace.contact.userId;
            setWorkspace(null);
            requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-contact-start="${id}"]`)?.focus());
          }} />
      ) : (
        <>
      <div id="bot-contacts-panel" role="tabpanel" aria-labelledby={`bot-contacts-tab-${tab}`} className="contacts-layout">
        <section className="contacts-list-pane" ref={listPane} aria-label={tab === 'contacts' ? t('contacts.tab.contacts', '联系人') : t('contacts.tab.requests', '新的联系人')}>
            {tab === 'contacts' ? (
              <>
                <div className="contacts-search-line" data-contacts-toolbar>
                  <SharedField id="contacts-search" type="search" ariaLabel={searchLabel} placeholder={searchLabel}
                    attrs={{ 'data-contacts-search': true }} value={keyword}
                    onChange={value => { setKeyword(value); if (selectedId) clearDetail(); }} />
                  <SharedSegments label={t('contacts.filter', '筛选联系人')} value={onlineOnly ? 'online' : 'all'}
                    onChange={value => { setOnlineOnly(value === 'online'); if (selectedId) clearDetail(); }}
                    items={[
                      { value: 'all', label: t('contacts.filter_all', '全部'), count: contacts.length, attrs: { 'data-contacts-filter': 'all' } },
                      { value: 'online', label: t('contacts.filter_online', '在线'), count: onlineCount, attrs: { 'data-contacts-filter': 'online' } },
                    ]} />
                </div>
                {contactState === 'loading' && <div className="state-row" role="status" data-contacts-status="loading"><Icon name="loader" />{t('rendererNext.contacts.loading', '正在读取联系人…')}</div>}
                {contactState === 'error' && (
                  <div className="state-card plugin-error" role="alert" data-contacts-status="error">
                    <Icon name="x-circle" /><div><strong>{t('rendererNext.contacts.failed', '读取联系人失败')}</strong><p>{contactError}</p></div>
                    <button type="button" className="text-button" data-contacts-retry onClick={() => void loadContacts()}>{t('rendererNext.retry', '重试')}</button>
                  </div>
                )}
                {contactState === 'ready' && !visible.length && (
                  <SharedEmptyState icon="users" status={{ 'data-contacts-status': 'empty' }}
                    title={keyword.trim() ? t('contacts.no_match', '没有匹配的联系人') : onlineOnly ? t('contacts.empty_online', '没有在线的联系人') : t('rendererNext.contacts.empty', '还没有联系人')} />
                )}
                {contactState === 'ready' && visible.length > 0 && (
                  <ul className="contacts-list">
                    {visible.map(contact => (
                      <li key={contact.userId}>
                        <button type="button" className="contacts-row" data-contact-id={contact.userId} aria-current={contact.userId === selectedId ? 'true' : undefined}
                          onClick={() => selectContact(contact)}>
                          <span className="contacts-row-main">
                            <strong>{contact.name}</strong>
                            {contact.phoneMasked && <span className="contacts-phone">{contact.phoneMasked}</span>}
                          </span>
                          <span className={`contacts-online is-${contact.online === true ? 'online' : contact.online === false ? 'offline' : 'unknown'}`}>
                            {contactStateLabel(contact, t)}
                          </span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            ) : (
              <>
                {requestState === 'loading' && <div className="state-row" role="status" data-contacts-requests-status="loading"><Icon name="loader" />{t('rendererNext.contacts.requestsLoading', '正在读取联系人申请…')}</div>}
                {requestState === 'error' && (
                  <div className="state-card plugin-error" role="alert" data-contacts-requests-status="error">
                    <Icon name="x-circle" /><div><strong>{t('rendererNext.contacts.requestsFailed', '读取联系人申请失败')}</strong><p>{requestError}</p></div>
                    <button type="button" className="text-button" data-contacts-requests-retry onClick={() => void loadRequests()}>{t('rendererNext.retry', '重试')}</button>
                  </div>
                )}
                {requestState === 'ready' && !requests.length && (
                  <SharedEmptyState icon="users" status={{ 'data-contacts-requests-status': 'empty' }}
                    title={t('contacts.requests_empty', '没有新的联系人申请。')} />
                )}
                {requestState === 'ready' && requests.length > 0 && (
                  <div className="contacts-requests">
                    {requestActionError && <p className="plugin-install-error" role="alert" data-contacts-request-error>{requestActionError}</p>}
                    <h3>{t('contacts.received_requests', '收到的申请')}</h3>
                    {incoming.length ? incoming.map(request => (
                      <article className="contacts-request" key={request.id} data-contact-request-id={request.id} data-request-direction="in">
                        <div className="plugin-detail-head"><strong>{requestPeer(request, t)}</strong><span className="plugin-status">{requestStateLabel(request, t)}</span></div>
                        {request.phoneMasked && <p className="contacts-phone">{request.phoneMasked}</p>}
                        {request.note && <p>{request.note}</p>}
                        <p className="contacts-request-meta">{timeLabel(request.createdAt)}</p>
                        {request.direction === 'in' && request.state === 'pending' && (
                          <div className="contacts-request-actions">
                            <SharedButton role="secondary" className="danger-button" label={t('contacts.reject', '拒绝')}
                              attrs={{ 'data-contact-reject': request.id }} disabled={requestBusy.has(request.id)}
                              onClick={() => void decideRequest(request, 'reject')} />
                            <SharedButton role="primary" label={t('contacts.accept', '通过')}
                              attrs={{ 'data-contact-accept': request.id }} disabled={requestBusy.has(request.id)}
                              onClick={() => void decideRequest(request, 'accept')} />
                          </div>
                        )}
                      </article>
                    )) : <p className="section-empty">{t('contacts.requests_empty', '没有新的联系人申请。')}</p>}
                    <h3>{t('contacts.sent_requests', '我发出的申请')}</h3>
                    {outgoing.length ? outgoing.map(request => (
                      <article className="contacts-request" key={request.id} data-contact-request-id={request.id} data-request-direction="out">
                        <div className="plugin-detail-head"><strong>{requestPeer(request, t)}</strong><span className="plugin-status">{requestStateLabel(request, t)}</span></div>
                        {request.phoneMasked && <p className="contacts-phone">{request.phoneMasked}</p>}
                        <p className="contacts-request-meta">{timeLabel(request.createdAt)}</p>
                      </article>
                    )) : <p className="section-empty">{t('rendererNext.contacts.noOutgoing', '没有发出的申请。')}</p>}
                  </div>
                )}
              </>
            )}
          </section>

        {selected && (
          <aside className="plugin-detail contacts-detail" data-contact-detail data-contact-detail-id={selected.userId}>
            <div className="contacts-detail-top">
              <SharedButton role="ghost" icon="chevron-left" label={t('contacts.back', '返回')}
                attrs={{ 'data-contacts-back': true }} onClick={() => clearDetail(true)} />
              <span className={`contacts-online is-${selected.online === true ? 'online' : selected.online === false ? 'offline' : 'unknown'}`}>{contactStateLabel(selected, t)}</span>
              <button type="button" className="primary-button" data-contact-start={selected.userId}
                onClick={() => setStartContact(selected)}>{t('contacts.start_chat', '发起对话')}</button>
            </div>
            <div className="plugin-detail-head"><h3 data-contact-detail-heading ref={detailTitle} tabIndex={-1}>{selected.name}</h3></div>
            <dl className="plugin-facts">
              {selected.phoneMasked && <><dt>{t('rendererNext.contacts.phone', '号码')}</dt><dd>{selected.phoneMasked}</dd></>}
              <dt>{t('contacts.default_agent', 'Agent')}</dt>
              <dd>
                <select data-contact-default-agent aria-label={t('contacts.default_agent', 'Agent')} value={selected.defaultAgentId || ''}
                  disabled={scopeState !== 'ready' || scopeBusy !== null}
                  onChange={(event) => void saveScope('agent', event.target.value)}>
                  <option value="">{t('contacts.default_agent_auto', '按接待时选择')}</option>
                  {selected.defaultAgentId && !scopeAgents.some(agent => agent.agent_id === selected.defaultAgentId) && (
                    <option value={selected.defaultAgentId}>{selected.defaultAgentId}</option>
                  )}
                  {scopeAgents.map(agent => <option key={agent.agent_id} value={agent.agent_id}>{agent.name || agent.agent_id}</option>)}
                </select>
              </dd>
              <dt>{t('contacts.default_workspace', '工作区')}</dt>
              <dd>
                <select data-contact-default-workspace aria-label={t('contacts.default_workspace', '工作区')} value={selected.defaultWorkspace || ''}
                  disabled={scopeState !== 'ready' || scopeBusy !== null}
                  onChange={(event) => void saveScope('workspace', event.target.value)}>
                  <option value="">{t('contacts.default_workspace_auto', '按接待时选择')}</option>
                  {selected.defaultWorkspace && !scopeSpaces.some(space => space.space_id === selected.defaultWorkspace) && (
                    <option value={selected.defaultWorkspace}>{selected.defaultWorkspace}</option>
                  )}
                  {scopeSpaces.map(space => <option key={space.space_id} value={space.space_id}>{space.name || space.space_id}</option>)}
                </select>
              </dd>
              {scopeState === 'loading' && <><dt /><dd className="contacts-scope-note" role="status">{t('rendererNext.contacts.scopeLoading', '正在读取可选 Agent 与工作区…')}</dd></>}
              {scopeState === 'error' && <><dt /><dd className="contacts-scope-error" role="alert" data-contact-scope-options-error>
                {scopeError} <button type="button" className="text-button" data-contact-scope-retry onClick={() => { scopeLoadedFor.current = null; void loadScopeOptions(); }}>{t('rendererNext.retry', '重试')}</button>
              </dd></>}
              {scopeSaveError && <><dt /><dd className="contacts-scope-error" role="alert" data-contact-scope-save-error>{scopeSaveError}</dd></>}
              {selected.assistantAgentId && <><dt>{t('rendererNext.contacts.assistant', '接待助手')}</dt><dd>{selected.assistantAgentId}</dd></>}
            </dl>
            <section className="contacts-history">
              <div className="contacts-history-head">
                <h3>{t('contacts.history', '往来记录')}</h3>
                {historyState === 'error' && <button type="button" className="text-button" data-contacts-history-retry onClick={retryHistory}>{t('rendererNext.retry', '重试')}</button>}
              </div>
              {historyState === 'loading' && <div className="state-row" role="status" data-contacts-history-status="loading"><Icon name="loader" />{t('rendererNext.contacts.historyLoading', '正在读取往来记录…')}</div>}
              {historyState === 'error' && <p className="plugin-install-error" role="alert" data-contacts-history-status="error">{historyError}</p>}
              {historyState === 'ready' && !history.length && <p className="section-empty" data-contacts-history-status="empty">{t('contacts.history_empty', '还没有往来记录')}</p>}
              {historyState === 'ready' && history.length > 0 && (
                <ul className="contacts-history-list">
                  {history.map((entry, index) => (
                    <li key={`${entry.at || ''}-${index}`} data-contact-history-index={index}>
                      <span className="contacts-history-time">{timeLabel(entry.at)}</span>
                      <span className="contacts-history-direction">{t(entry.direction === 'out' ? 'contacts.history_out' : 'contacts.history_in', entry.direction === 'out' ? '发起' : '来访')}</span>
                      <span className="contacts-history-summary">{entry.summary}</span>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <div className="contacts-danger-row">
              <span>{t('rendererNext.contacts.deleteHint', '删除后双方都不能再向对方发起对话。')}</span>
              <button type="button" className="secondary-button danger-button" data-contact-delete={selected.userId}
                onClick={() => openDelete(selected)}>{t('contacts.delete', '删除联系人')}</button>
            </div>
          </aside>
        )}
      </div>
        </>
      )}
      </div>

      {startContact && (
        <ContactStartDialog contact={startContact} t={t} accountGeneration={accountGeneration}
          onCancel={() => {
            const id = startContact.userId;
            setStartContact(null);
            requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-contact-start="${id}"]`)?.focus());
          }}
          onOpen={(conversationId) => {
            const contact = startContact;
            setStartContact(null);
            setWorkspace({ contact, conversationId });
          }} />
      )}

      {addOpen && (
        <ContactsDialog
          title={t('contacts.add', '添加联系人')}
          description={t('contacts.add_prompt', '输入对方手机号')}
          onClose={closeAdd}
          initialFocus="[data-contact-add-phone]"
          footer={<>
            <Button label={t('common.cancel', '取消')} disabled={addRequestState === 'sending'}
              attrs={{ 'data-contact-add-cancel': '' }} onClick={closeAdd} />
            <Button disabled={addLookupState === 'looking' || addRequestState === 'sending' || !addPhone.trim()}
              attrs={{ 'data-contact-add-lookup': '' }} onClick={() => void lookupPhone()}
              label={addLookupState === 'looking' ? t('rendererNext.contacts.lookupLoading', '正在查找…') : t('rendererNext.contacts.lookup', '查找')} />
            {addLookup && addLookup.registered && !addLookup.is_contact && addLookup.discoverable && (
              <Button role="primary" disabled={addRequestState === 'sending'} attrs={{ 'data-contact-add-request': '' }}
                onClick={() => void sendAddRequest()}
                label={addRequestState === 'sending' ? t('rendererNext.contacts.requestSending', '正在发起…') : t('rendererNext.contacts.requestSend', '发起申请')} />
            )}
          </>}>
          <label htmlFor="contact-add-phone">{t('rendererNext.contacts.phone', '手机号')}</label>
          <input id="contact-add-phone" data-contact-add-phone type="tel" value={addPhone} autoComplete="off"
            disabled={addRequestState === 'sending'} onChange={(event) => {
              if (addRequestLock.current) return;
              addOperation.current += 1;
              lookupLock.current = null;
              setAddPhone(event.target.value);
              setAddLookup(null);
              setAddLookupState('idle');
              setAddError('');
            }} />
          {addLookup && (
            <dl className="plugin-facts" data-contact-add-result>
              <dt>{t('rendererNext.contacts.lookupRegistered', '已注册')}</dt><dd>{addLookup.registered ? t('rendererNext.contacts.yes', '是') : t('rendererNext.contacts.no', '否')}</dd>
              <dt>{t('rendererNext.contacts.lookupDiscoverable', '可查找')}</dt><dd>{addLookup.discoverable ? t('rendererNext.contacts.yes', '是') : t('rendererNext.contacts.no', '否')}</dd>
              <dt>{t('rendererNext.contacts.lookupContact', '已是联系人')}</dt><dd>{addLookup.is_contact ? t('rendererNext.contacts.yes', '是') : t('rendererNext.contacts.no', '否')}</dd>
            </dl>
          )}
          {addError && <p className="plugin-install-error" role="alert" data-contact-add-error>{addError}</p>}
        </ContactsDialog>
      )}

      {deleteTarget && (
        <ContactsDialog
          alert
          title={t('contacts.delete_title', '删除联系人')}
          description={t('contacts.delete_message', '删除后双方都不能再向对方发起；本机往来记录会保留。')}
          onClose={cancelDelete}
          initialFocus="[data-contact-delete-cancel]"
          footer={<>
            <Button label={t('common.cancel', '取消')} disabled={deleteState === 'deleting'}
              attrs={{ 'data-contact-delete-cancel': '' }} onClick={cancelDelete} />
            <Button role="danger" disabled={deleteState === 'deleting'} attrs={{ 'data-contact-delete-confirm': '' }}
              onClick={() => void confirmDelete()}
              label={deleteState === 'deleting' ? t('rendererNext.contacts.deleting', '正在删除…') : t('contacts.delete', '删除联系人')} />
          </>}>
          <p>{deleteTarget.name}</p>
          {deleteState === 'failed' && <p className="plugin-install-error" role="alert" data-contact-delete-error>{deleteError}</p>}
        </ContactsDialog>
      )}
    </section>
  );
}

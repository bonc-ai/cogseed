import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { z } from 'zod';
import { invokeContract } from '../api/bridge';
import { listBotSessions, listBotWorkspaces, workspaceHistory } from '../api/botWorkspaces';
import type { useI18n } from '../i18n';
import { BotDetailAction, BotDetailArtifacts } from './BotDetailArtifacts';
import { SettingsConfirm } from './DesktopSettingsControls';
import { SharedTabs } from './SharedPageParts';
import { SharedField } from './SharedFormControls';
import './bot-conversation-details.css';

type T = ReturnType<typeof useI18n>['t'];
type SpaceScope = string | null | undefined;
export type AssistantDetailTab = 'abilities' | 'tasks' | 'rules' | 'routines' | 'artifacts' | 'history';
type ReadTab = Extract<AssistantDetailTab, 'rules' | 'history'>;

const tabs = [
  { value: 'tasks', fallback: '任务' },
  { value: 'abilities', fallback: '能力' },
  { value: 'rules', fallback: '规则' },
  { value: 'routines', fallback: '例程' },
  { value: 'artifacts', fallback: '产物' },
  { value: 'history', fallback: '历史' },
] satisfies { value: AssistantDetailTab; fallback: string }[];

const rulesContract = {
  channel: 'personal_bot.list_rules',
  result: z.object({ rules: z.array(z.object({
    ruleId: z.string(), purpose: z.string(), assetVersion: z.string(), versionChanged: z.boolean().optional(), revokedAt: z.string().optional(),
  })) }),
} as const;

const revokeRuleContract = {
  channel: 'personal_bot.revoke_rule', result: z.object({ revoked: z.boolean() }),
} as const;

export type AssistantHistoryRecord = z.output<typeof workspaceHistory>;

type ReadResult =
  | { kind: 'rules'; rules: z.output<typeof rulesContract.result>['rules'] }
  | { kind: 'history'; sessions: AssistantHistoryRecord[] };
type ReadState =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; result: ReadResult };

async function readDetails(kind: ReadTab, assistantId: string, spaceId: SpaceScope): Promise<ReadResult> {
  if (kind === 'rules') return { kind, ...await invokeContract(rulesContract, { agentId: assistantId }) };
  return { kind, sessions: await readAssistantHistory(assistantId, spaceId) };
}

export async function readAssistantHistory(assistantId: string, spaceId?: SpaceScope, conversationIds?: readonly string[]) {
  async function lookup(ids?: readonly string[]) {
    const { sessions } = await listBotSessions(assistantId, spaceId, ids ? 100 : 50, ids);
    return sessions;
  }
  async function readSelected(ids: readonly string[]) {
    const rows: AssistantHistoryRecord[] = [];
    for (let i = 0; i < ids.length; i += 100) rows.push(...await lookup(ids.slice(i, i + 100)));
    return rows;
  }
  const [sessions, workspaces] = await Promise.all([
    conversationIds ? readSelected(conversationIds) : lookup(),
    spaceId === null ? [] : listBotWorkspaces(assistantId),
  ]);
  // The existing history endpoint returns rows bound to the assistant. Use its
  // current workspace scope separately to omit titles from former workspaces.
  const allowed = new Set(workspaces.map(space => space.space_id));
  return sessions.filter(row =>
    (spaceId === undefined || row.space_id === spaceId) && (row.space_id === null || allowed.has(row.space_id)));
}

import { listConversationPins, revokeConversationPin, type PinnedAsset } from '../api/pins';

type Pin = PinnedAsset;
type PinDecision = { kind: 'unpin'; item: Pin } | { kind: 'rule'; item: Pin; purpose: string };
const confirmContract = {
  channel: 'personal_bot.confirm_rule', result: z.object({ rule: z.object({ ruleId: z.string().min(1) }) }),
};

// The host rechecks aliases, visibility, task scope and the frozen version.
function canProposeRule({ assetId, title, version }: Pin) {
  if (!title.trim() || !version.trim() || assetId.startsWith('skill-')) return false;
  return /^[A-Za-z0-9_-]{1,160}$/.test(assetId) || /^md-rule:[A-Za-z0-9_-]{1,120}:.+/.test(assetId);
}

type DetailScope = {
  readOnly: boolean;
  assistantId: string;
  assistantName: string;
  t: T;
  accountGeneration: { current: number };
};

function HistoryPins({ cid, readOnly, assistantId, assistantName, t, accountGeneration }: DetailScope & { cid: string }) {
  const [account] = useState(accountGeneration.current);
  const [items, setItems] = useState<Pin[]>();
  const [failed, setFailed] = useState(false);
  const [revision, setRevision] = useState(0);
  const [decision, setDecision] = useState<PinDecision>();
  const [pending, setPending] = useState<PinDecision>();
  const [notice, setNotice] = useState<{ key: string; error: boolean }>();
  const mounted = useRef(false);
  const saving = useRef(false);
  const current = () => mounted.current && accountGeneration.current === account;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    if (accountGeneration.current !== account) return;
    let active = true;
    setFailed(false);
    setItems(undefined);
    void listConversationPins(cid).then(nextItems => {
      if (active && accountGeneration.current === account) setItems(nextItems);
    }, () => {
      if (active && accountGeneration.current === account) setFailed(true);
    });
    return () => { active = false; };
  }, [accountGeneration, account, cid, revision]);

  async function apply() {
    if (!decision || saving.current || !current()) return;
    saving.current = true;
    setPending(decision);
    setDecision(undefined);
    setNotice(undefined);
    const { item } = decision;
    try {
      if (decision.kind === 'unpin') {
        await revokeConversationPin(item.projectionId);
        if (current()) setRevision(value => value + 1);
      } else {
        await invokeContract(confirmContract, {
          agentId: assistantId, conversationId: cid, assetId: item.assetId, assetVersion: item.version, purpose: decision.purpose,
        });
        if (current()) setNotice({ key: 'personal_bot.rule_confirmed', error: false });
      }
    } catch (error) {
      const changed = error instanceof Error && 'code' in error && error.code === 'rule_version_changed';
      if (current()) setNotice({ error: true, key: decision.kind === 'unpin' ? 'rendererNext.detail.unpinFailed'
        : changed ? 'rendererNext.detail.versionChanged' : 'personal_bot.rule_confirm_failed' });
    } finally {
      saving.current = false;
      if (current()) setPending(undefined);
    }
  }

  if (failed) return <small role="alert">{t('rendererNext.detail.pinsFailed')}
    <BotDetailAction label={t('common.retry')} onClick={() => setRevision(value => value + 1)} /></small>;
  if (!items) return <small role="status">{t('common.loading')}</small>;
  if (!items.length) return <small role="status">{t('rendererNext.detail.pinsEmpty')}</small>;
  const title = (item: Pin) => item.title || t('rendererNext.detail.pinUnavailable');
  const version = (item: Pin) => t('personal_bot.rule_version', undefined, { version: item.version });
  // Unpin acts on a projection, which may contain several independently reusable assets.
  const groups = new Map<string, Pin[]>();
  for (const item of items) {
    const rows = groups.get(item.projectionId);
    if (rows) rows.push(item);
    else groups.set(item.projectionId, [item]);
  }
  const group = (item: Pin) => groups.get(item.projectionId) ?? [item];
  const unpinLabel = (item: Pin) => group(item).length > 1
    ? t('rendererNext.detail.unpinGroup', undefined, { n: group(item).length }) : t('rendererNext.detail.unpin');
  return <>
    <ul className="bot-detail-items">
      {items.map(item => <li key={JSON.stringify([item.projectionId, item.assetId])}>
        <strong>{title(item)}</strong>
        {item.version && <span>{version(item)}</span>}
        {!readOnly && canProposeRule(item) && <RulePurpose t={t} disabled={!!pending}
          loading={pending?.kind === 'rule' && pending.item === item}
          onReview={purpose => setDecision({ kind: 'rule', item, purpose })} />}
        {!readOnly && group(item)[0] === item && <BotDetailAction label={unpinLabel(item)} disabled={!!pending}
          attrs={{ 'data-bot-detail-unpin': '' }} loading={pending?.kind === 'unpin' && pending.item === item}
          onClick={() => setDecision({ kind: 'unpin', item })} />}
      </li>)}
    </ul>
    {notice && <small role={notice.error ? 'alert' : 'status'}>{t(notice.key)}</small>}
    {!readOnly && decision && <SettingsConfirm t={t} danger={decision.kind === 'unpin'}
      title={decision.kind === 'rule' ? t('rendererNext.detail.reuse') : unpinLabel(decision.item)}
      description={decision.kind === 'rule'
        ? t('rendererNext.detail.reuseConfirm', undefined, { assistant: assistantName, title: title(decision.item),
          version: decision.item.version, purpose: decision.purpose })
        : t('rendererNext.detail.unpinConfirm', undefined, { titles: group(decision.item).map(title).join(', ') })}
      action={t('common.confirm')} onClose={() => setDecision(undefined)} onConfirm={() => void apply()} />}
  </>;
}

function RulePurpose({ t, disabled, loading, onReview }: {
  t: T; disabled: boolean; loading: boolean; onReview: (purpose: string) => void;
}) {
  const [purpose, setPurpose] = useState('');
  const id = useId();
  return <>
    <label htmlFor={id}>{t('rendererNext.detail.rulePurpose')}
      <SharedField id={id} value={purpose} onChange={setPurpose} disabled={disabled} required
        attrs={{ maxlength: 200, 'data-bot-rule-purpose': '' }} />
    </label>
    <BotDetailAction label={t('rendererNext.detail.reuse')} disabled={disabled || !purpose.trim()} loading={loading}
      attrs={{ 'data-bot-detail-reuse': '' }} onClick={() => onReview(purpose.trim())} />
  </>;
}

function DetailsReadPanel({ readOnly, kind, assistantId, assistantName, spaceId, t, accountGeneration, onOpenHistory }: DetailScope & {
  kind: ReadTab;
  spaceId: SpaceScope;
  onOpenHistory: (record: AssistantHistoryRecord) => void;
}) {
  const [expanded, setExpanded] = useState<string>();
  const [account] = useState(accountGeneration.current);
  const [state, setState] = useState<ReadState>({ status: 'loading' });
  const [revision, setRevision] = useState(0);
  const [ruleToRevoke, setRuleToRevoke] = useState<{ ruleId: string; purpose: string }>();
  const [revoking, setRevoking] = useState(false);
  const [revokeError, setRevokeError] = useState(false);
  const activePanel = useRef(false);
  const revocationInFlight = useRef(false);

  useLayoutEffect(() => {
    activePanel.current = true;
    return () => { activePanel.current = false; };
  }, []);

  useEffect(() => {
    if (accountGeneration.current !== account) return;
    let active = true;
    setState({ status: 'loading' });
    void readDetails(kind, assistantId, spaceId).then(result => {
      if (active && account === accountGeneration.current) setState({ status: 'ready', result });
    }, error => {
      if (active && account === accountGeneration.current) {
        setState({ status: 'error', message: error instanceof Error ? error.message : String(error) });
      }
    });
    return () => { active = false; };
  }, [accountGeneration, account, assistantId, kind, revision, spaceId]);

  async function revokeSelectedRule() {
    const current = () => activePanel.current && account === accountGeneration.current;
    if (!ruleToRevoke || revocationInFlight.current || !current()) return;
    revocationInFlight.current = true;
    setRuleToRevoke(undefined);
    setRevoking(true);
    setRevokeError(false);
    try {
      await invokeContract(revokeRuleContract, { agentId: assistantId, ruleId: ruleToRevoke.ruleId });
      if (current()) setRevision(value => value + 1);
    } catch {
      if (current()) setRevokeError(true);
    } finally {
      revocationInFlight.current = false;
      if (current()) setRevoking(false);
    }
  }

  if (state.status === 'loading') return <p className="state-row" role="status">{t('common.loading', '加载中…')}</p>;
  if (state.status === 'error') {
    return <div className="state-card" role="alert">
      <div><strong>{kind === 'rules' ? t('personal_bot.rules_failed', '规则读取失败')
        : t('rendererNext.detail.historyFailed', '无法读取历史记录')}</strong><p>{state.message}</p></div>
      <BotDetailAction label={t('common.retry')} attrs={{ 'data-bot-detail-retry': '' }} onClick={() => setRevision(value => value + 1)} />
    </div>;
  }

  const { result } = state;
  if (result.kind === 'rules') {
    if (!result.rules.length) return <p className="section-empty">{t('personal_bot.rules_empty', '还没有确认过的规则')}</p>;
    return <>
      <p className="section-empty">{t('rendererNext.detail.assistantScope', '适用于当前助手')}</p>
      <ul className="bot-detail-items">
        {result.rules.map(rule => <li key={rule.ruleId}>
          <strong>{rule.purpose || t('personal_bot.rule_default_purpose', '同类任务')}</strong>
          <span>{rule.revokedAt ? t('personal_bot.rule_revoked', '已撤销')
            : rule.versionChanged ? t('rendererNext.detail.versionChanged') : t('rendererNext.detail.ruleConfirmed', '已确认')}</span>
          <small>{t('personal_bot.rule_version', '版本 {version}', { version: rule.assetVersion })}</small>
          {!rule.revokedAt && <BotDetailAction label={t('personal_bot.rule_revoke')} attrs={{ 'data-bot-detail-revoke-rule': rule.ruleId }}
            disabled={revoking} onClick={() => setRuleToRevoke(rule)} />}
        </li>)}
      </ul>
      {revokeError && <p role="alert">{t('personal_bot.rule_revoke_failed')}</p>}
      {ruleToRevoke && <SettingsConfirm t={t} title={t('personal_bot.rule_revoke')}
        description={t('personal_bot.rule_revoke_confirm', '撤销此规则？', { purpose: ruleToRevoke.purpose })}
        action={t('personal_bot.rule_revoke')} danger onClose={() => setRuleToRevoke(undefined)}
        onConfirm={() => void revokeSelectedRule()} />}
    </>;
  }
  if (!result.sessions.length) return <p className="section-empty">{t('rendererNext.detail.historyEmpty', '此空间暂无历史记录。')}</p>;
  return <ul className="bot-detail-items">
    {result.sessions.map(session => <li key={session.conversation_id}>
      <BotDetailAction label={session.title || t('chat.untitled')} attrs={{ 'data-bot-detail-history-open': session.conversation_id }}
        onClick={() => onOpenHistory(session)} />
      {Number.isFinite(Date.parse(session.updated_at)) && <small>
        <time dateTime={session.updated_at}>{new Date(session.updated_at).toLocaleString()}</time>
      </small>}
      <BotDetailAction label={t('rendererNext.detail.pinnedAssets')}
        attrs={{ 'data-bot-detail-pins': session.conversation_id, 'aria-expanded': String(expanded === session.conversation_id) }}
        onClick={() => setExpanded(expanded === session.conversation_id ? undefined : session.conversation_id)} />
      {expanded === session.conversation_id && <HistoryPins readOnly={readOnly} cid={session.conversation_id} assistantId={assistantId}
        assistantName={assistantName} t={t} accountGeneration={accountGeneration} />}
    </li>)}
  </ul>;
}

export function BotConversationDetails({
  assistantId, assistantName, spaceId, t, accountGeneration, readOnly, keepReadPanel, children, onOpenHistory, routines, abilities, active, onTabChange,
}: DetailScope & {
  spaceId: SpaceScope;
  // History playback needs its source row mounted for focus return.
  keepReadPanel: boolean;
  children: ReactNode;
  onOpenHistory: (record: AssistantHistoryRecord) => void;
  abilities: ReactNode;
  routines: ReactNode;
  active: AssistantDetailTab;
  onTabChange: (tab: AssistantDetailTab) => void;
}) {
  const id = useId();
  const panelId = (tab: AssistantDetailTab) => `${id}-panel-${tab}`;
  const tabId = (tab: AssistantDetailTab) => `${id}-tab-${tab}`;

  return <div className="bot-conversation-details">
    <SharedTabs className="bot-detail-tabs" label={t('rendererNext.detail.tabsLabel', '助手详情')}
      value={active} onChange={onTabChange} items={tabs.map(({ value, fallback }) => ({
        value, label: t(`rendererNext.detail.${value}`, fallback),
        attrs: { id: tabId(value), 'aria-controls': panelId(value), 'data-bot-detail-tab': value },
      }))} />
    {tabs.map(({ value }) => (
      <div key={value} id={panelId(value)} role="tabpanel" aria-labelledby={tabId(value)}
        hidden={active !== value} tabIndex={value === 'tasks' ? undefined : 0}>
        {active === value && <p className="bot-detail-tab-description">{t(`rendererNext.detail.${value}Description`)}</p>}
        {value === 'tasks' ? children
          : active !== value ? null
            : value === 'abilities' ? abilities
            : value === 'routines' ? routines
              : value === 'artifacts' ? <BotDetailArtifacts assistantId={assistantId} spaceId={spaceId} t={t} accountGeneration={accountGeneration} />
              : keepReadPanel && <DetailsReadPanel readOnly={readOnly} key={JSON.stringify([value, assistantId, spaceId === undefined ? [] : [spaceId], accountGeneration.current])}
                kind={value} assistantId={assistantId} assistantName={assistantName} spaceId={spaceId} t={t} accountGeneration={accountGeneration}
                onOpenHistory={onOpenHistory} />}
      </div>
    ))}
  </div>;
}

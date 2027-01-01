import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { MAX_COMPOSER_REFERENCES } from '../../../shared/personal-bot-thread-contract';
import type { AgentSummary } from '../api/agents';
import type { WorkspaceMemberCandidate } from '../api/botWorkspaces';
import type { ContactRecord } from '../api/contacts';
import { listComposerReferences, type ComposerReference } from '../api/composer';
import type { useI18n } from '../i18n';
import { Checkbox, SharedButton, SharedField } from './SharedFormControls';
import { SharedTabs } from './SharedPageParts';
import type { Addressing, Edit } from './composerMentions';
import { A2A_CONTACT_PREFIX } from './a2aComposeGuard';

type Tab = 'agents' | 'contacts' | 'skills' | 'artifacts' | 'assets';
type T = ReturnType<typeof useI18n>['t'];
export type PickerState = Edit & { mode: 'members' | 'mentions'; query: string };
type Skill = { id: string; name: string };
export function navigatePicker(event: React.KeyboardEvent, panel: HTMLElement | null) {
  if (!panel || event.nativeEvent.isComposing || event.keyCode === 229 || event.shiftKey) return false;
  if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return false;
  event.preventDefault();
  const options = Array.from(panel.querySelectorAll<HTMLElement>('[data-picker-choice]:not(:disabled)'));
  const previous = options.findIndex(el => el.closest('.is-current'));
  if (event.key === 'Enter') {
    options[Math.max(0, previous)]?.click();
  } else if (options.length) {
    const index = (previous + (event.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length;
    panel.querySelector('.is-current')?.classList.remove('is-current');
    const row = options[index].closest<HTMLElement>('.picker-row')!;
    row.classList.add('is-current');
    row.scrollIntoView({ block: 'nearest' });
  }
  return true;
}

export function ComposerPicker({ t, picker, owner, spaceId, agents, collaborators, contacts, addressing, onMember,
  onDone, onManage, skills, skillId, onSkill, references, onReference, availability, onRetry }: {
  t: T; picker: PickerState; owner: { agent_id: string; name: string }; spaceId: string | null;
  agents: ReadonlyMap<string, AgentSummary>; collaborators: WorkspaceMemberCandidate[]; contacts: ContactRecord[];
  addressing: Addressing; onMember: (id: string, name: string) => void; onDone: () => void; onManage?: () => void;
  skills: Skill[]; skillId: string; onSkill: (id: string) => void;
  references: ComposerReference[]; onReference: (ref: ComposerReference) => void;
  availability: 'loading' | 'ready' | 'error'; onRetry: () => void;
}) {
  const id = useId();
  const [tab, setTab] = useState<Tab>('agents');
  const [query, setQuery] = useState(picker.query);
  const [revision, setRevision] = useState(0);
  const [resources, setResources] = useState<ComposerReference[] | 'error'>();
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const focusSearch = () => panel.current?.querySelector<HTMLInputElement>('input[type=search]')?.focus({ preventScroll: true });
  useLayoutEffect(() => { if (picker.mode === 'members') focusSearch(); }, [picker.mode]);
  useLayoutEffect(() => { setQuery(picker.query); }, [picker.query]);
  useEffect(() => {
    if (tab !== 'artifacts' && tab !== 'assets') return;
    let current = true;
    void listComposerReferences(tab === 'assets' ? 'asset' : 'artifact', spaceId)
      .then(rows => { if (current) setResources(rows); }, () => { if (current) setResources('error'); });
    return () => { current = false; };
  }, [tab, spaceId, revision]);
  const needle = query.trim().toLocaleLowerCase();
  const matches = (name: string) => name.toLocaleLowerCase().includes(needle);
  const members = picker.mode === 'members';
  const ids = members ? [owner.agent_id, ...addressing.members] : [...new Set(addressing.marks.map(mark => mark.id))];
  const tabs: Tab[] = ['agents', ...(contacts.length ? ['contacts' as const] : []),
    ...(spaceId ? ['skills', 'artifacts', 'assets'] as const : ['skills', 'assets'] as const)];
  const searchLabel = tab === 'contacts' ? t('contacts.search_placeholder', '搜索联系人')
    : t(tab === 'agents' ? 'agent_picker.search_placeholder' : 'agent_picker.search_' + tab + '_placeholder');
  const rows: { key: string; group: string; name: string; detail: string; locked: boolean }[] = [{
    key: owner.agent_id, group: t('composer.members.group_owner'), name: owner.name,
    detail: t('rendererNext.collab.ownerHint'), locked: members,
  }];
  for (const kind of ['external', 'native'] as const) {
    for (const candidate of collaborators) {
      if (candidate.agentId === owner.agent_id || candidate.kind !== kind || candidate.reasons.includes('outside_space')) continue;
      const agent = agents.get(candidate.agentId);
      const detail = candidate.selectable
        ? kind === 'external' ? t('composer.members.external_hint', undefined, { cli: agent?.runtime?.cli ?? candidate.name })
          : String(agent?.description || t('composer.members.task_hint'))
        : kind === 'external' && spaceId ? t('rendererNext.botWorkspace.externalDispatchLimit')
          : t('composer.members.reason.' + (candidate.primaryReason || 'unknown'));
      rows.push({ key: candidate.agentId, group: t(kind === 'external' ? 'composer.members.group_external' : 'composer.members.group_collaborators'),
        name: candidate.name, detail, locked: !candidate.selectable && !ids.includes(candidate.agentId) });
    }
  }
  for (const key of ids) {
    if (!rows.some(row => row.key === key)) rows.push({ key, name: agents.get(key)?.name ?? t('rendererNext.workspaces.recipientUnavailable'),
      group: t('rendererNext.workspaces.unavailable'), detail: t('composer.members.retained_hint'), locked: false });
  }
  const visible = rows.filter(row => matches(row.name + ' ' + row.detail));
  const choices = tab === 'skills' ? skills.filter(item => matches(item.name)) : [];
  const selectedRefs = new Set(references.map(ref => ref.key));
  const limitReached = selectedRefs.size >= MAX_COMPOSER_REFERENCES;
  const refs = Array.isArray(resources) ? resources.filter(row => matches(row.name)) : [];
  useLayoutEffect(() => {
    const node = list.current;
    if (!node) return;
    node.scrollTop = 0;
    node.querySelector('.is-current')?.classList.remove('is-current');
    node.querySelector('[data-picker-choice]:not(:disabled)')?.closest('.picker-row')?.classList.add('is-current');
  }, [tab, query, resources, availability, skills.length]);
  return <div ref={panel} className="bot-picker">
    <SharedTabs<Tab> label={t('rendererNext.workspaces.recipient')} value={tab} className="bot-picker-tabs"
      items={tabs.map(value => ({ value, label: value === 'contacts' ? t('contacts.tab.contacts', '联系人') : t('agent_picker.tab_' + value), attrs: { 'data-picker-tab': value } }))}
      onChange={value => { if (value !== tab) { setTab(value); setQuery(''); setResources(undefined); } requestAnimationFrame(focusSearch); }} />
    <SharedField id={id + '-search'} type="search" value={query} onChange={setQuery}
      placeholder={searchLabel} attrs={{ 'aria-label': searchLabel, autoComplete: 'off', 'data-picker-search': '' }}
      onKeyDown={event => { navigatePicker(event, panel.current); }} />
    <div className="composer-recipient-list" ref={list}>
      {tab === 'agents' && <>
        {availability === 'error' && <SharedButton role="ghost" label={t('composer.members.retry_availability')} onClick={onRetry} />}
        {availability === 'loading' && <p role="status">{t('composer.members.reason.loading')}</p>}
        {visible.map((row, index) => <div key={row.key}>
          {row.group !== visible[index - 1]?.group && <div className="picker-group">{row.group}</div>}
          <label className={'picker-row' + (row.locked ? ' is-locked' : '')} title={row.detail}>
            <span className="picker-check"><Checkbox id={id + '-row-' + index} label={row.name}
              disabled={row.locked} value={ids.includes(row.key)} onChange={() => { if (!row.locked) onMember(row.key, row.name); }}
              attrs={{ 'data-picker-choice': '', 'data-composer-recipient-option': row.key }} /></span>
            <span className="picker-description"><strong>{row.name}</strong><small>{row.detail}</small></span>
          </label>
        </div>)}
        {!visible.length && <p data-composer-recipient-empty>{t('composer.members.no_match')}</p>}
      </>}
      {tab === 'contacts' && <>
        {contacts.filter(contact => matches(contact.name)).map((contact, index) => {
          const id = A2A_CONTACT_PREFIX + contact.userId;
          return <label className="picker-row" key={id} title={contact.assistantAgentId || contact.defaultAgentId || contact.name}>
            <span className="picker-check"><Checkbox id={id + '-row-' + index} label={contact.name}
              value={addressing.marks.some(mark => mark.id === id)} onChange={() => onMember(id, contact.name)}
              attrs={{ 'data-picker-choice': '', 'data-composer-recipient-option': id }} /></span>
            <span className="picker-description"><strong>{contact.name}</strong><small>{t('composer.a2a.recipient_external', '外部联系人')}</small></span>
          </label>;
        })}
        {!contacts.some(contact => matches(contact.name)) && <p>{t('contacts.search_placeholder', '搜索联系人')}</p>}
      </>}
      {tab === 'skills' && <>
        {choices.map(item => <div className="picker-row" key={item.id}>
          <SharedButton role="ghost" label={item.name} icon={item.id === skillId ? 'check' : undefined}
            attrs={{ 'data-picker-choice': item.id }} onClick={() => onSkill(item.id === skillId ? '' : item.id)} />
        </div>)}
        {!choices.length && <p>{t('skills.no_match')}</p>}
      </>}
      {(tab === 'assets' || tab === 'artifacts') && <>
        {!resources ? <p role="status">{t('common.loading')}</p> : resources === 'error'
          ? <SharedButton label={t('common.retry')} onClick={() => { setResources(undefined); setRevision(v => v + 1); }} />
          : !refs.length && <p>{t('agent_picker.' + tab + (needle ? '_no_match' : '_empty'))}</p>}
        {refs.map(row => <div className="picker-row" key={row.key}>
          <SharedButton role="ghost" label={row.name} disabled={row.blocked || (limitReached && !selectedRefs.has(row.key))}
            icon={selectedRefs.has(row.key) ? 'check' : undefined}
            attrs={{ 'data-picker-choice': row.key }} onClick={() => onReference(row)} />
          {row.blocked && <small>{t(row.ownerOnly ? 'cognition.block_reason_owner_only' : 'agent_picker.ref_blocked')}</small>}
        </div>)}
      </>}
    </div>
    <div className="bot-picker-foot">
      <span aria-live="polite">
        {tab === 'agents' && t(members ? 'rendererNext.collab.memberCount' : 'composer.members.mention_count', undefined, { n: ids.length })}
        {(tab === 'assets' || tab === 'artifacts') && limitReached && t('agent_picker.ref_too_many')}
      </span>
      {tab === 'agents' && onManage && <SharedButton iconOnly icon="users" role="ghost" label={t('rendererNext.workspaces.manageCollaborators')}
        attrs={{ 'data-bot-team-open': '' }} onClick={onManage} />}
      <SharedButton role="ghost" label={t('composer.members.done')} attrs={{ 'data-composer-members-done': '' }} onClick={onDone} />
    </div>
  </div>;
}

import { type Ref, useImperativeHandle, useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { readBotWorkspaceSkills } from '../api/botWorkspaces';
import type { Bot } from '../api/directory';
import type { SpaceItem } from '../api/spaces';
import type { AgentSummary } from '../api/agents';
import type { PersonalBotCollaborationAvailabilityResult } from '../../../shared/personal-bot-directory-contract';
import {
  attachLibraryFile, createComposerDraft, pinComposerSubmission, pickComposerDraft, readComposerStatus,
  sendComposerStream, type ComposerIntent, type ComposerReference, type DraftEntry,
} from '../api/composer';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Field, SharedButton } from './SharedFormControls';
import { ComposerPicker, navigatePicker, type PickerState } from './ComposerPicker';
import { editAddressing, removeMember, replaceMention, taskText, type Addressing } from './composerMentions';
import { listSkills } from '../api/connections';
import { BotModelPicker, modelOptionKey, useBotModelCatalog, useBotVoice, type BotExecutionConfig } from './BotComposerTools';
import { clearComposerShellOutput, rememberComposerShellOutput, useComposerShellOutput } from './useComposerShellOutput';
import type { SubmissionActivity } from './useThreadExecution';

type T = ReturnType<typeof useI18n>['t'];
type State = 'idle' | 'pinning' | 'sending' | 'accepted' | 'unconfirmed' | 'referenceInvalid' | 'error';

interface PendingSubmission {
  phase: 'preparing' | 'sending';
  requestId: string;
  cid?: string;
  assistantId: string;
  spaceId: string | null;
  content: string;
}

interface DraftHandle {
  draftCid: string;
  bindingToken: string;
  assistantId: string;
  spaceId: string | null;
}

interface ComposerDraft {
  content: string;
  handle: DraftHandle | null;
  selected: DraftEntry[];
  addressing: Addressing;
  references: ComposerReference[];
  skillId: string;
  models: Record<string, BotExecutionConfig | null>;
}

// Draft content and receipts stay in the account-scoped workbench memory.
const pendingByScope = new Map<string, PendingSubmission>();
const draftsByScope = new Map<string, ComposerDraft>();

function newRequestId(): string {
  return `req-${crypto.randomUUID()}`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function clearComposerPending(): void {
  pendingByScope.clear();
  draftsByScope.clear();
  clearComposerShellOutput();
}

export type LibraryDraftTarget = {
  append: (text: string) => boolean;
  attach: (source: { path: string; spaceId?: string; current: () => boolean }) => Promise<boolean>;
};

export function Composer({ libraryTarget, assistant, spaces, spaceId, workspaceSelection, onSpaceChange, onManageCollaborators,
  available, visible, collaborators, availability, onRetry, agents, t, onAccepted, onExecutionStart, accountGeneration, branchCid, workspaceRevision,
  hasTimelineMessage, timelineReadFailed, onWorkspaceDenied }: {
  onWorkspaceDenied: () => void;
  libraryTarget: Ref<LibraryDraftTarget>;
  assistant: Bot;
  spaces: SpaceItem[];
  spaceId: string | null;
  workspaceSelection: string;
  workspaceRevision: number;
  onSpaceChange: (value: string) => void;
  onManageCollaborators?: () => void;
  available: boolean;
  visible: boolean;
  availability: 'loading' | 'ready' | 'error';
  onRetry: () => void;
  collaborators: PersonalBotCollaborationAvailabilityResult['candidates'];
  agents: ReadonlyMap<string, AgentSummary>;
  t: T;
  onAccepted: (cid?: string) => void;
  onExecutionStart?: (cid: string) => SubmissionActivity;
  accountGeneration: { current: number };
  branchCid?: string;
  hasTimelineMessage: (cid: string, messageId: string) => boolean;
  timelineReadFailed: boolean;
}) {
  const scopeKey = branchCid ? JSON.stringify([assistant.agent_id, spaceId, branchCid]) : JSON.stringify([assistant.agent_id, spaceId]);
  const savedDraft = draftsByScope.get(scopeKey);
  const [content, setContent] = useState(savedDraft?.content ?? '');
  const [addressing, setAddressing] = useState<Addressing>(savedDraft?.addressing ?? { marks: [], members: [] });
  const [references, setReferences] = useState<ComposerReference[]>(savedDraft?.references ?? []);
  const mirror = useRef<HTMLDivElement>(null);
  const [skillId, setSkillId] = useState(savedDraft?.skillId ?? '');
  const [workspaceSkills, setWorkspaceSkills] = useState<{
    revision: number; rows: Awaited<ReturnType<typeof readBotWorkspaceSkills>>;
  }>();
  const [models, setModels] = useState(savedDraft?.models ?? {});
  const [state, setState] = useState<State>('idle');
  const [error, setError] = useState('');
  const [pending, setPending] = useState<PendingSubmission | null>(null);
  const [notice, setNotice] = useState('');
  const [acceptedMessage, setAcceptedMessage] = useState<{ cid: string; messageId: string } | null>(null);
  const [draftHandle, setDraftHandle] = useState<DraftHandle | null>(savedDraft?.handle ?? null);
  const [selected, setSelected] = useState<DraftEntry[]>(savedDraft?.selected ?? []);
  const [attachState, setAttachState] = useState<'idle' | 'picking'>('idle');
  const [attachError, setAttachError] = useState('');
  const toolOutput = useComposerShellOutput(scopeKey, visible, accountGeneration);
  const busy = state === 'pinning' || state === 'sending' || attachState === 'picking';
  const generation = accountGeneration;
  const mountAccount = generation.current;
  const submitLock = useRef<string | null>(null);
  const activePicker = useRef<symbol | null>(null);
  const composing = useRef(false);
  const acceptedRef = useRef(false);
  const mounted = useRef(true);
  const refreshRef = useRef(onAccepted);
  const draftRef = useRef<DraftHandle | null>(null);
  const selectedRef = useRef<DraftEntry[]>([]);
  const attachmentMenu = useRef<HTMLDetailsElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const recipientMenu = useRef<HTMLDivElement>(null);
  const recipientTrigger = useRef<HTMLButtonElement>(null);
  const recipientMenuId = useId();
  const [picker, setPicker] = useState<PickerState | null>(null);
  const [recipientOpen, setRecipientOpen] = useState(false);
  const activeSkills = workspaceSkills?.revision === workspaceRevision ? workspaceSkills.rows : [];
  const selectedSkill = activeSkills.find(skill => skill.id === skillId);
  const unavailableSkill = Boolean(skillId && !selectedSkill);
  const chosen = addressing.members.map(id => collaborators.find(row => row.agentId === id));
  const unavailableMember = chosen.some(row => !row?.selectable || row.reasons.includes('outside_space'));
  const hasTask = Boolean(taskText(content, addressing.marks).replace(/^[@＠]$/, ''));
  const selectedAgentId = assistant.agent_id;
  const modelRecipient = agents.get(selectedAgentId) ?? { agent_id: selectedAgentId };
  const modelCatalog = useBotModelCatalog(modelRecipient, accountGeneration);
  const selectedModel = models[selectedAgentId] ?? null;
  const effectiveModel = selectedModel && (modelCatalog.external || modelCatalog.options.some(option =>
    modelOptionKey(option) === modelOptionKey(selectedModel))) ? selectedModel : null;
  const modelBlocked = Boolean(selectedModel && !modelCatalog.external && modelCatalog.status !== 'ready');
  const acceptedVisible = Boolean(acceptedMessage && hasTimelineMessage(acceptedMessage.cid, acceptedMessage.messageId));
  useLayoutEffect(() => {
    if (!modelCatalog.external && modelCatalog.status === 'ready' && selectedModel && !effectiveModel) {
      setModels(current => ({ ...current, [selectedAgentId]: null }));
    }
  }, [effectiveModel, modelCatalog.external, modelCatalog.status, selectedAgentId, selectedModel]);
  useLayoutEffect(() => {
    if (acceptedVisible || timelineReadFailed) setAcceptedMessage(null);
  }, [acceptedVisible, timelineReadFailed]);
  const locked = busy || Boolean(pending) || !available || assistant.enabled === false;
  const appendDictation = useCallback((text: string) => {
    setContent(current => current ? `${current.trimEnd()} ${text}` : text);
  }, []);
  const voice = useBotVoice({ t, scopeKey: JSON.stringify([mountAccount, scopeKey, selectedAgentId]),
    disabled: locked || !visible, onText: appendDictation });
  useLayoutEffect(() => {
    refreshRef.current = onAccepted;
    draftRef.current = draftHandle;
    selectedRef.current = selected;
    if (mountAccount === generation.current) {
      draftsByScope.set(scopeKey, { content, handle: draftHandle, selected, addressing, references, skillId, models });
    }
  }, [scopeKey, mountAccount, generation, onAccepted, content, draftHandle, selected, addressing, references, skillId, models]);

  useLayoutEffect(() => {
    if (!available || !visible || branchCid) return;
    let current = true;
    const request = spaceId ? readBotWorkspaceSkills(assistant.agent_id, spaceId)
      : listSkills().then(rows => rows.filter(skill => skill.enabled).map(({ id, name }) => ({ id, name })));
    void request.then(rows => {
      if (!current || mountAccount !== accountGeneration.current) return;
      setWorkspaceSkills({ revision: workspaceRevision, rows });
    }, () => {
      if (current && mountAccount === accountGeneration.current) setWorkspaceSkills(undefined);
    });
    return () => { current = false; };
  }, [accountGeneration, assistant.agent_id, available, branchCid, mountAccount, spaceId, visible, workspaceRevision]);

  useLayoutEffect(() => {
    mounted.current = true;
    acceptedRef.current = false;
    const saved = pendingByScope.get(scopeKey);
    if (saved) {
      setPending(saved);
      if (!savedDraft) setContent(saved.content);
      setState('unconfirmed');
      setNotice(t('composer.pending_notice', '上次发送尚未确认；可查询回执，不会重复派发。'));
    }
    return () => {
      mounted.current = false;
      activePicker.current = null;
    };
  }, [scopeKey]); // The workbench remounts this editor on a scope change.

  // Invalidate preparation even when the same editor is hidden and then shown
  // again. After a write starts, keep the original receipt for explicit recovery.
  useLayoutEffect(() => () => {
    const request = pendingByScope.get(scopeKey);
    if (!request || request.requestId !== submitLock.current || request.phase === 'sending') return;
    submitLock.current = null;
    pendingByScope.delete(scopeKey);
    setPending(null);
    setState('idle');
  }, [scopeKey, visible, workspaceSelection]);

  const accept = useCallback((submitted: PendingSubmission, messageId?: string) => {
    if (acceptedRef.current) return;
    acceptedRef.current = true;
    pendingByScope.delete(scopeKey);
    const draft = draftsByScope.get(scopeKey);
    if (draft?.content.trim() === submitted.content) {
      draftsByScope.set(scopeKey, { ...draft, content: '', handle: null, selected: [], references: [], addressing: { ...draft.addressing, marks: [] }, skillId: '' });
    }
    if (!mounted.current) return;
    setPending(null);
    setContent((current) => current.trim() === submitted.content ? '' : current);
    setDraftHandle(null);
    setSelected([]);
    setSkillId('');
    setAddressing(current => ({ ...current, marks: [] }));
    setReferences([]);
    setState('accepted');
    setError('');
    setAcceptedMessage(submitted.cid && messageId ? { cid: submitted.cid, messageId } : null);
    refreshRef.current(submitted.cid);
  }, [scopeKey]);

  const queryPending = useCallback(async () => {
    if (!pending || busy || submitLock.current) return;
    const account = generation.current;
    submitLock.current = 'query';
    setState('sending');
    setError('');
    try {
      const status = await readComposerStatus(pending.requestId);
      if (!mounted.current || account !== generation.current) return;
      if (status?.requestId === pending.requestId
        && (!pending.cid || status.cid === pending.cid) && status.claim?.state === 'accepted') {
        const activity = onExecutionStart?.(status.cid);
        activity?.recover(status);
        activity?.end();
        accept({ ...pending, cid: status.cid }, status.claim.messageId);
        return;
      }
      setState('unconfirmed');
      setError(t('composer.unconfirmed', '尚未收到接受回执；不会重复派发。'));
    } catch (cause) {
      if (!mounted.current || account !== generation.current) return;
      setState('unconfirmed');
      setError(errorText(cause));
    } finally {
      if (mounted.current && account === generation.current) submitLock.current = null;
    }
  }, [accept, busy, generation, onExecutionStart, pending, t]);

  const ensureDraft = useCallback(async (): Promise<DraftHandle> => {
    const existing = draftRef.current;
    if (existing?.assistantId === assistant.agent_id && existing.spaceId === spaceId) return existing;
    const created = await createComposerDraft(assistant.agent_id, spaceId);
    return { ...created, assistantId: assistant.agent_id, spaceId };
  }, [assistant.agent_id, spaceId]);

  const pickAttachments = useCallback(async (kind: 'file' | 'directory' | Parameters<LibraryDraftTarget['attach']>[0]) => {
    if (locked || submitLock.current || activePicker.current) return false;
    const account = generation.current;
    const token = Symbol();
    activePicker.current = token;
    const library = typeof kind === 'object' ? kind : null;
    const isCurrent = () => mounted.current && account === generation.current
      && activePicker.current === token;
    setAttachState('picking');
    setAttachError('');
    try {
      const handle = await ensureDraft();
      if (!isCurrent() || (library && !library.current())) return false;
      setDraftHandle(handle);
      const result = typeof kind === 'object' ? await attachLibraryFile(handle, kind) : await pickComposerDraft(handle, kind);
      if (!isCurrent() || (library && !library.current())) return false;
      setSelected((current) => {
        const byId = new Map(current.map((item) => [item.attachmentId, item]));
        for (const item of result.items) {
          if (typeof item.attachmentId === 'string' && item.attachmentId
            && typeof item.revision === 'string' && /^[a-f0-9]{64}$/.test(item.revision)) {
            byId.set(item.attachmentId, { name: item.name, attachmentId: item.attachmentId, revision: item.revision });
          }
        }
        return [...byId.values()];
      });
      if (result.errors.length) {
        setAttachError(result.errors.map((item) => `${item.name}: ${item.error}`).join(' · '));
      }
      return !result.errors.length && result.items.length > 0;
    } catch (cause) {
      if (library) throw cause;
      if (isCurrent()) setAttachError(errorText(cause));
      return false;
    } finally {
      if (isCurrent()) {
        activePicker.current = null;
        setAttachState('idle');
      }
    }
  }, [locked, ensureDraft, generation]);



  const submit = useCallback(async (event?: React.FormEvent) => {
    event?.preventDefault();
    if (!visible || composing.current || submitLock.current || locked || voice.active || voice.busy || activePicker.current
      || pendingByScope.has(scopeKey) || unavailableSkill || unavailableMember || !hasTask || picker) return;
    if (modelBlocked || (selectedModel && !modelCatalog.external && modelCatalog.isPending())) return;
    const text = content.trim();
    if (!text) return;
    const account = generation.current;
    const submitted: PendingSubmission = {
      phase: 'preparing',
      requestId: newRequestId(),
      assistantId: assistant.agent_id,
      spaceId,
      content: text,
    };
    const draft = draftRef.current;
    const draftAttachments = draft?.assistantId === submitted.assistantId && draft.spaceId === submitted.spaceId && selectedRef.current.length
      ? { draftCid: draft.draftCid, bindingToken: draft.bindingToken, selected: selectedRef.current }
      : undefined;
    submitLock.current = submitted.requestId;
    const current = () => mounted.current && account === generation.current && submitLock.current === submitted.requestId;
    acceptedRef.current = false;
    rememberComposerShellOutput(scopeKey);
    setState('pinning');
    setError('');
    setNotice('');
    setAcceptedMessage(null);
    setPending(submitted);
    pendingByScope.set(scopeKey, submitted);
    const intent: ComposerIntent = {
      members: addressing.members,
      externalMember: chosen.some(row => row?.kind === 'external'),
      mentions: [...new Set(addressing.marks.map(mark => mark.id))],
      // Both pin and dispatch use the exact same ordered locators. Display
      // labels, access state and picker keys never become trusted inputs.
      references: references.map(({ kind, source, name }) => kind === 'asset' ? { kind, source } : { kind, source, name }),
      ...(selectedSkill ? { skill: selectedSkill } : {}),
      executionConfig: effectiveModel ?? undefined,
    };
    let activity: SubmissionActivity | undefined;
    try {
      const receipt = await pinComposerSubmission(submitted.requestId, text, {
        assistantId: submitted.assistantId,
        spaceId: submitted.spaceId,
        branchCid,
      }, draftAttachments, intent);
      if (!current()) return;
      if (!receipt || receipt.requestId !== submitted.requestId || !receipt.cid || !Array.isArray(receipt.attachments)) {
        throw new Error(String((receipt as { error?: unknown } | null)?.error || t('composer.unconfirmed', '尚未收到接受回执；不会重复派发。')));
      }
      submitted.cid = receipt.cid;
      submitted.phase = 'sending';
      rememberComposerShellOutput(scopeKey, {
        requestId: submitted.requestId, assistantId: submitted.assistantId, spaceId: submitted.spaceId, cid: receipt.cid,
      });
      pendingByScope.set(scopeKey, submitted);
      if (mounted.current) setPending(submitted);
      if (receipt.claim?.state === 'accepted') {
        accept(submitted, receipt.claim.messageId);
        return;
      }
      if (mounted.current) setState('sending');
      let acceptedByEvent = false;
      let invalidReference = false;
      let disconnected = false;
      activity = onExecutionStart?.(receipt.cid);
      const handle = sendComposerStream(receipt.cid, text, submitted.requestId, receipt.attachments, (event) => {
        if (account !== generation.current) return;
        if (event?.type === 'error') {
          disconnected = true;
          if (event.text === 'E_COMPOSER_REFERENCE_INVALID') invalidReference = true;
        }
        if (event?.type !== 'accepted') {
          activity?.event(event);
        } else if (event.accepted === true && event.cid === receipt.cid && event.submit_request_id === submitted.requestId) {
          acceptedByEvent = true;
          activity?.event(event);
          accept(submitted, typeof event.message_id === 'string' ? event.message_id : undefined);
        }
      }, intent);
      try { await handle.promise; } catch { disconnected = true; }
      activity?.end(disconnected);
      if (account !== generation.current || (acceptedByEvent && !disconnected)) return;
      // Only an explicit rejection before message persistence unlocks this
      // draft. A lost acknowledgement must still be resolved by request id.
      if (invalidReference && !acceptedByEvent) {
        pendingByScope.delete(scopeKey);
        if (mounted.current) {
          setPending(null);
          setState('referenceInvalid');
        }
        return;
      }
      const status = await readComposerStatus(submitted.requestId).catch(error => {
        if (!acceptedByEvent) throw error;
        return null;
      });
      if (account !== generation.current) return;
      if (status?.requestId === submitted.requestId && status.cid === submitted.cid && status.claim?.state === 'accepted') {
        activity?.recover(status);
        accept(submitted, status.claim.messageId);
        return;
      }
      if (acceptedByEvent) return;
      if (mounted.current) {
        setState('unconfirmed');
        setError(t('composer.unconfirmed', '尚未收到接受回执；不会重复派发。'));
      }
    } catch (cause) {
      if (account !== generation.current || submitLock.current !== submitted.requestId) return;
      if (submitted.phase === 'preparing') pendingByScope.delete(scopeKey);
      if (!mounted.current) return;
      if (submitted.phase === 'preparing' && cause instanceof Error && 'code' in cause
        && (cause.code === 'space_unavailable' || cause.code === 'agent_outside_space')) {
        onWorkspaceDenied();
        return;
      }
      if (submitted.phase !== 'preparing') {
        setState('unconfirmed');
      } else {
        setPending(null);
        setState('error');
      }
      setError(errorText(cause));
    } finally {
      activity?.end();
      if (submitLock.current === submitted.requestId) submitLock.current = null;
    }
  }, [accept, assistant.agent_id, addressing, references, branchCid, content, effectiveModel, generation, locked, modelBlocked, modelCatalog, onExecutionStart, onWorkspaceDenied, scopeKey, selectedModel,
    chosen, unavailableMember, hasTask, picker, selectedSkill, spaceId, t, unavailableSkill, visible, voice.active, voice.busy]);

  const missingTarget = spaceId !== null && !spaces.some(space => space.space_id === spaceId);
  const disabled = locked || voice.active || voice.busy;
  useImperativeHandle(libraryTarget, () => ({
    attach: pickAttachments,
    append(text: string) {
      const field = input.current;
      if (!visible || disabled || !field || field.disabled || missingTarget || composing.current
        || submitLock.current || generation.current !== mountAccount || !text.trim()) return false;
      const next = content + (content && !content.endsWith('\n') ? '\n' : '') + text;
      setAddressing(editAddressing(content, next, addressing, next.length));
      setContent(next);
      setPicker(null);
      requestAnimationFrame(() => {
        if (field !== input.current || !field.isConnected || field.value !== next) return;
        field.focus();
        field.setSelectionRange(next.length, next.length);
      });
      return true;
    },
  }), [addressing, content, disabled, generation, missingTarget, mountAccount, pickAttachments, visible]);
  const sending = state === 'sending' || state === 'pinning';
  const sendLabel = sending ? t('composer.sending', '发送中…') : t('composer.send', '发送');
  const attachLabel = t('rendererNext.workspaces.attach', '添加附件');
  const voiceLabel = voice.active ? t('rendererNext.workspaces.stopVoice', '停止录音') : t('chat.stt.title', '语音输入');
  const workspaceLabel = t('sidebar.workspace', '工作空间');
  const defaultSpaceLabel = t('personal_bot.default_space');
  const workspaceName = spaces.find(space => space.space_id === spaceId)?.name
    ?? (missingTarget ? t('rendererNext.spacesLoading', '正在读取空间列表…') : defaultSpaceLabel);
  const allLabel = t('rendererNext.workspaces.allHistory');
  const targetLabel = t('rendererNext.workspaces.sendTarget', undefined, { space: workspaceName });
  const recipientLabel = t('rendererNext.workspaces.recipient', '选择协作助手');
  const recipientName = [assistant.name, ...chosen.map(row => row?.name ?? t('rendererNext.workspaces.recipientUnavailable'))].join('、');

  function closeRecipientMenu(restore = false) {
    const menu = recipientMenu.current;
    if (menu?.matches(':popover-open')) menu.hidePopover();
    setPicker(null);
    if (restore) requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
  }

  useLayoutEffect(() => {
    if (picker && visible && !disabled) {
      if (!recipientMenu.current?.matches(':popover-open')) recipientMenu.current?.showPopover();
    } else if (picker) closeRecipientMenu();
  }, [picker, visible, disabled]);

  function updateMention(field: HTMLTextAreaElement, next: Addressing) {
    const end = field.selectionStart;
    const token = field.value.slice(0, end).match(/(?:^|\s)[@＠]([^\s@＠]*)$/u);
    const start = token ? end - token[1].length - 1 : end;
    if (disabled || end !== field.selectionEnd || !token || next.marks.some(m => m.start === start)) {
      if (picker) closeRecipientMenu();
      return;
    }
    setPicker({ start, end, query: token[1], mode: 'mentions' });
  }

  function changeText(field: HTMLTextAreaElement) {
    const next = editAddressing(content, field.value, addressing, field.selectionStart);
    setContent(field.value);
    setAddressing(next);
    if (!composing.current) updateMention(field, next);
  }

  function chooseRecipient(id: string, name: string) {
    if (!picker) return;
    const checked = picker.mode === 'members' ? addressing.members.includes(id) : addressing.marks.some(mark => mark.id === id);
    if (checked) {
      const next = removeMember(content, addressing, id);
      setAddressing(next.addressing);
      setContent(next.text);
      setPicker({ ...picker, start: next.text.length, end: next.text.length, query: '' });
      return;
    }
    if (id !== assistant.agent_id && !addressing.members.includes(id) && addressing.members.length >= 19) {
      setError(t('rendererNext.collab.limit'));
      return;
    }
    const next = replaceMention(content, addressing, picker, id, name, assistant.agent_id);
    setAddressing(next.addressing);
    setContent(next.text);
    setPicker({ ...picker, start: next.caret, end: next.caret, query: '' });
    requestAnimationFrame(() => input.current?.setSelectionRange(next.caret, next.caret));
  }

  function finishReference() {
    if (picker?.mode === 'mentions' && picker.start !== picker.end) {
      const text = content.slice(0, picker.start) + content.slice(picker.end);
      setAddressing(editAddressing(content, text, addressing, picker.start));
      setContent(text);
    }
    closeRecipientMenu(true);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) return;
    if (picker && navigatePicker(event, recipientMenu.current)) return;
    if (event.key === 'Backspace' || event.key === 'Delete') {
      const { selectionStart: a, selectionEnd: b } = event.currentTarget;
      const left = a === b && event.key === 'Backspace' ? a - 1 : a;
      const right = a === b && event.key === 'Delete' ? b + 1 : b;
      const hit = addressing.marks.filter(mark => mark.end > left && mark.start < right);
      if (hit.length) {
        event.preventDefault();
        const start = Math.min(a, hit[0].start);
        const text = content.slice(0, start) + content.slice(Math.max(b, hit[hit.length - 1].end));
        setAddressing(editAddressing(content, text, addressing, start));
        setContent(text);
        requestAnimationFrame(() => input.current?.setSelectionRange(start, start));
        return;
      }
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void submit();
    }
  }

  return (
    <form id="react-composer-form" className="composer" hidden={!visible} onSubmit={(event) => void submit(event)}>
      <div className="composer-card">
        {workspaceSelection === 'all' && <strong className="composer-target" role="status"
          data-composer-send-target={spaceId ?? 'default'}>{targetLabel}</strong>}
        {(attachError || selected.length > 0) && <div className="composer-attachments">
          {attachError && <p className="plugin-install-error" role="alert" data-composer-attachment-error>{attachError}</p>}
          {selected.length > 0 && (
            <ul className="composer-attachment-list">
              {selected.map((item) => (
                <li key={item.attachmentId} data-composer-attachment-id={item.attachmentId}>
                  <span>{item.name}</span>
                  <span className="composer-attachment-state">{t('composer.attachment_selected', '已选择')}</span>
                  <button type="button" className="text-button" data-composer-attachment-remove
                    disabled={disabled} onClick={() => setSelected((current) => current.filter((row) => row.attachmentId !== item.attachmentId))}>
                    {t('composer.remove_attachment', '移除')}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>}
        <label className="sr-only" htmlFor="react-composer-input">{t('composer.placeholder', '输入消息')}</label>
        {(references.length > 0 || skillId) && <div className="composer-refs">
          {skillId && <SharedButton icon="x" role="ghost" disabled={disabled}
            label={selectedSkill?.name || t('rendererNext.workspaces.skillUnavailable')}
            attrs={{ 'data-composer-workspace-skill': skillId, 'aria-label': t('rendererNext.collab.removeSkill') }}
            onClick={() => setSkillId('')} />}
          {references.map(item => <SharedButton key={item.key} icon="x" role="ghost" label={item.name}
            attrs={{ 'aria-label': t('composer.remove_attachment') + ' ' + item.name }}
            disabled={disabled} onClick={() => {
              if (state === 'referenceInvalid') setState('idle');
              setReferences(rows => rows.filter(row => row.key !== item.key));
            }} />)}
        </div>}
        <div className="composer-address-editor">
          {!!addressing.marks.length && <div className="composer-mention-mirror" ref={mirror} aria-hidden="true">
            {addressing.marks.map((mark, index) => <span key={mark.start}>
              {content.slice(addressing.marks[index - 1]?.end ?? 0, mark.start)}<span className="composer-mention-text">{content.slice(mark.start, mark.end)}</span>
            </span>)}{content.slice(addressing.marks.at(-1)?.end)}{'\u200b'}
          </div>}
          <textarea id="react-composer-input" ref={input} data-composer-input value={content}
            onChange={event => changeText(event.target)}
            onScroll={event => { if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop; }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={event => { composing.current = false; changeText(event.currentTarget); }}
            onKeyDown={onKeyDown}
            placeholder={t('rendererNext.workspaces.inputPlaceholder', '输入消息…')}
            rows={2} disabled={locked} />
        </div>
        <div className="composer-tool-row">
          <div className="composer-tool-group">
            <details ref={attachmentMenu} className="composer-file-menu" onBlur={event => {
              if (!event.currentTarget.contains(event.relatedTarget)) event.currentTarget.open = false;
            }} onKeyDown={event => {
              if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.currentTarget.open) {
                event.stopPropagation();
                event.currentTarget.open = false;
                event.currentTarget.querySelector('summary')?.focus();
              }
            }}>
              <summary className="composer-tool-button" title={attachLabel} aria-label={attachLabel}
                onClick={event => { if (disabled) event.preventDefault(); }} aria-disabled={disabled}>
                <Icon name="plus" />
              </summary>
              <div className="composer-popover composer-file-menu-panel">
                <button type="button" className="text-button" data-composer-attach-file disabled={disabled}
                  onClick={() => { if (attachmentMenu.current) attachmentMenu.current.open = false; void pickAttachments('file'); }}>
                  <Icon name="file-text" />{t('composer.attach_files', '添加文件')}
                </button>
                <button type="button" className="text-button" data-composer-attach-directory disabled={disabled}
                  onClick={() => { if (attachmentMenu.current) attachmentMenu.current.open = false; void pickAttachments('directory'); }}>
                  <Icon name="folder" />{t('composer.attach_folder', '添加文件夹')}
                </button>
              </div>
            </details>
            <button ref={recipientTrigger} type="button" className="composer-chip composer-recipient"
              data-composer-recipient disabled={disabled}
              aria-label={recipientLabel + ' · ' + recipientName} title={recipientName} aria-expanded={recipientOpen}
              aria-controls={recipientMenuId} onClick={() => {
                if (recipientOpen) { closeRecipientMenu(); return; }
                setPicker({ start: content.length, end: content.length, query: '', mode: 'members' });
              }}>
              <span className="composer-mention-mark" aria-hidden="true">@</span>
              <span className="composer-chip-name">{assistant.name}</span>
              {addressing.members.length > 0 && <span className="composer-mention-mark">+{addressing.members.length}</span>}
              <Icon name="chevron-down" />
            </button>
            <span className="composer-divider" aria-hidden="true" />
            <label className="composer-chip composer-space-chip">
              <Icon name="layout-grid" />
              <span className="composer-space-name" aria-hidden="true">{workspaceSelection === 'all' ? allLabel : workspaceName}</span>
              <Icon name="chevron-down" />
              <Field kind="select" id="react-composer-target-space" value={workspaceSelection} ariaLabel={workspaceLabel}
                attrs={{ 'data-composer-target-space': '', title: workspaceSelection === 'all' ? allLabel + ' · ' + targetLabel : workspaceName }}
                disabled={Boolean(branchCid) || busy || voice.active || voice.busy || Boolean(pending)}
                onChange={onSpaceChange}
                options={[{ value: 'all', label: allLabel }, { value: 'default', label: defaultSpaceLabel },
                  ...spaces.map(space => ({ value: space.space_id, label: space.name }))]} />
            </label>
          </div>
          <div className="composer-tool-group">
            <BotModelPicker t={t} recipient={modelRecipient} catalog={modelCatalog} disabled={disabled}
              value={modelCatalog.status === 'ready' ? effectiveModel : selectedModel}
              onChange={value => setModels(current => ({ ...current, [selectedAgentId]: value }))} />
            <button type="button" className="composer-tool-button" aria-label={voiceLabel} title={voiceLabel}
              aria-pressed={voice.active} data-composer-voice disabled={locked} onClick={voice.toggle}>
              <Icon name={voice.active ? 'stop' : 'mic'} />
            </button>
            <button type="submit" className="composer-tool-button composer-send" aria-label={sendLabel} title={sendLabel}
              data-composer-send disabled={disabled || modelBlocked || !hasTask || unavailableSkill || unavailableMember}>
              <Icon name={sending ? 'loader' : 'arrow-up'} />
            </button>
          </div>
        </div>
        <div ref={recipientMenu} id={recipientMenuId} className="composer-popover composer-recipient-menu"
          popover="auto" role="group" aria-label={recipientLabel} data-composer-recipient-menu
          onToggle={event => {
            const open = event.currentTarget.matches(':popover-open');
            setRecipientOpen(open);
            if (open && picker?.mode === 'members') {
              event.currentTarget.querySelector<HTMLInputElement>('[data-picker-search]')?.focus({ preventScroll: true });
            }
            if (!open) setPicker(null);
          }}
          onKeyDown={event => {
            if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
              event.preventDefault();
              event.stopPropagation();
              (picker?.mode === 'mentions' ? input.current : recipientTrigger.current)?.focus();
              closeRecipientMenu();
            }
          }}>
          {picker && <ComposerPicker t={t} picker={picker} owner={assistant} spaceId={spaceId}
            agents={agents} collaborators={collaborators} addressing={addressing} onMember={chooseRecipient}
            availability={availability} onRetry={onRetry} onDone={() => closeRecipientMenu(true)}
            onManage={onManageCollaborators && (() => {
              closeRecipientMenu();
              recipientTrigger.current?.focus();
              onManageCollaborators();
            })}
            skills={activeSkills} skillId={skillId} onSkill={id => { setSkillId(id); finishReference(); }}
            references={references} onReference={row => {
              if (state === 'referenceInvalid') setState('idle');
              if (references.some(ref => ref.key === row.key)) setReferences(refs => refs.filter(ref => ref.key !== row.key));
              else setReferences(refs => [...refs, row]);
              finishReference();
            }} />}
        </div>
      </div>
      {visible && (toolOutput.stdout || toolOutput.stderr || toolOutput.gap || toolOutput.truncated) && (
        <figure className="composer-tool-output" data-composer-tool-output>
          <figcaption>{t('composer.shell_output', 'Shell 输出预览')}</figcaption>
          {toolOutput.gap && <p>{t('composer.shell_output_gap', '部分 Shell 输出已过期或被覆盖。')}</p>}
          {toolOutput.truncated && <p>{t('composer.shell_output_truncated', 'Shell 输出超过预览上限。')}</p>}
          {toolOutput.stdout && <pre aria-label="stdout">{toolOutput.stdout}</pre>}
          {toolOutput.stderr && <pre aria-label="stderr">{toolOutput.stderr}</pre>}
        </figure>
      )}
      <div className="sr-only" aria-live="polite">
        {state === 'pinning' && <span role="status">{t('composer.pinning', '正在绑定发送目标…')}</span>}
        {state === 'sending' && <span role="status">{t('composer.sending', '发送中…')}</span>}
        {visible && state === 'accepted' && acceptedMessage && !acceptedVisible && !timelineReadFailed &&
          <span role="status" data-composer-status="accepted">{t('composer.accepted', '已受理，正在更新消息…')}</span>}
      </div>
      <div className="composer-status" aria-live="polite">
        {unavailableMember && <span role="alert">{t('rendererNext.workspaces.recipientUnavailable')}</span>}
        {addressing.marks.length > 0 && !hasTask && <span>{t('composer.members.need_task')}</span>}
        {attachState === 'picking' && <span role="status" data-composer-attachment-status>{t('composer.attaching', '正在选择附件…')}</span>}
        {voice.active && <span role="status">{voice.partial || t('chat.stt.listening', '正在聆听…')}</span>}
        {voice.error && <span role="alert">{voice.error}</span>}
        {state === 'unconfirmed' && (
          <span role="alert" data-composer-status="unconfirmed">
            {error || notice}
            {pending && <button type="button" className="text-button" data-composer-query onClick={() => void queryPending()}>{t('composer.query', '查询发送状态')}</button>}
          </span>
        )}
        {state === 'referenceInvalid' &&
          <span role="alert" data-composer-status="error">{t('rendererNext.collab.referenceInvalid')}</span>}
        {state === 'error' && <span role="alert" data-composer-status="error">{error}</span>}
      </div>
    </form>
  );
}

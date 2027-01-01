import { type Ref, useImperativeHandle, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { isExternalModelRecipient } from '../api/composerTools';
import { usePersonalSupplement } from './usePersonalSupplement';
import { LibraryPicker, LibraryActions, type LibraryFile, type Delivery, type LibraryJob } from './LibraryTransfer';
import { studyPrompt } from './studyResult';
import { readBotWorkspaceSkills } from '../api/botWorkspaces';
import type { Bot } from '../api/directory';
import type { SpaceItem } from '../api/spaces';
import type { AgentSummary } from '../api/agents';
import { listContacts, type ContactRecord } from '../api/contacts';
import { prepareContactConversation, sendContactQuestion } from '../api/a2a';
import type { PersonalBotCollaborationAvailabilityResult } from '../../../shared/personal-bot-directory-contract';
import {
  attachLibraryFile, attachmentDisplayLabel, createComposerDraft, importComposerDropped, pinComposerSubmission, pickComposerDraft, readComposerStatus,
  sendComposerStream, type ComposerIntent, type ComposerReference, type DraftEntry,
} from '../api/composer';
import { hasDroppedFiles, leftDropBoundary, readDroppedFiles } from '../utils/fileDrop';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Field, SharedButton } from './SharedFormControls';
import { ComposerPicker, navigatePicker, type PickerState } from './ComposerPicker';
import { editAddressing, removeMember, replaceMention, shiftMentions, taskText, type Addressing, type Edit } from './composerMentions';
import { blockA2AComposition, contactUserIdFromMention, isA2AContactId } from './a2aComposeGuard';
import { listSkills } from '../api/connections';
import { resolveBotModel } from '../api/composerTools';
import { BotModelPicker, useBotModelCatalog, useBotVoice, type BotExecutionConfig } from './BotComposerTools';
import { clearComposerShellOutput, rememberComposerShellOutput, useComposerShellOutput } from './useComposerShellOutput';
import type { SubmissionActivity, TurnActivity } from './useThreadExecution';

type T = ReturnType<typeof useI18n>['t'];
type State = 'idle' | 'pinning' | 'sending' | 'accepted' | 'unconfirmed' | 'referenceInvalid' | 'error';

const RUNTIME_CONTINUATION_MODEL_LOCKED_CODE = 'E_RUNTIME_CONTINUATION_MODEL_LOCKED';

interface PendingSubmission {
  study?: boolean;
  studyDelivery?: Delivery;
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

function draftScope(assistantId: string, spaceId: string | null, cid?: string) {
  return JSON.stringify(cid ? [assistantId, spaceId, cid] : [assistantId, spaceId]);
}

export function readSessionDraftText(assistantId: string, spaceId: string | null, cid: string) {
  const scope = draftScope(assistantId, spaceId, cid);
  return pendingByScope.has(scope) ? undefined : draftsByScope.get(scope)?.content;
}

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
  canAcceptDrop?: () => boolean;
  dropFiles?: (files: FileList | readonly File[]) => Promise<boolean>;
};

export function Composer({ delivery, onStudyAccepted, consumed, primaryCid, activeTurn, quote, clearQuote, libraryTarget, assistant, spaces, spaceId, workspaceSelection, onSpaceChange, onAddSpace, onManageCollaborators,
  available, visible, collaborators, availability, onRetry, agents, t, onAccepted, onExecutionStart, accountGeneration, branchCid, workspaceRevision,
  onConfigureModel, hasTimelineMessage, timelineReadFailed, onWorkspaceDenied }: {
  primaryCid?: string;
  branchCid?: string;
  activeTurn?: TurnActivity & { runId: string };
  quote?: { source_cid: string; source_msg_id: string; text: string };
  clearQuote: () => void;
  onConfigureModel: () => void;
  onWorkspaceDenied: () => void;
  onStudyAccepted?: (cid: string, messageId: string, job: Delivery) => void;
  delivery?: Delivery; consumed?: () => void;
  libraryTarget: Ref<LibraryDraftTarget>;
  assistant: Bot;
  spaces: SpaceItem[];
  spaceId: string | null;
  workspaceSelection: string;
  workspaceRevision: number;
  onSpaceChange: (value: string) => void;
  onAddSpace?: () => void;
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
  hasTimelineMessage: (cid: string, messageId: string) => boolean;
  timelineReadFailed: boolean;
}) {
  const scopeKey = draftScope(assistant.agent_id, spaceId, branchCid);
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
  const [showLibrary, setShowLibrary] = useState(false);
  useLayoutEffect(() => {
    if (!visible) setShowLibrary(false);
  }, [visible]);
  const deliverySeen = useRef<Delivery | undefined>(undefined);
  const [selected, setSelected] = useState<DraftEntry[]>(savedDraft?.selected ?? []);
  const [attachState, setAttachState] = useState<'idle' | 'picking'>('idle');
  const [attachError, setAttachError] = useState('');
  const [a2aContacts, setA2aContacts] = useState<ContactRecord[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const toolOutput = useComposerShellOutput(scopeKey, visible, accountGeneration);
  const supplement = usePersonalSupplement(visible && available ? primaryCid : undefined,
    assistant.agent_id, spaceId, accountGeneration, content, setContent);
  const busy = supplement.busy || state === 'pinning' || state === 'sending' || attachState === 'picking';
  // A user draft can still change scope while the host prepares its pin.
  // The layout cleanup cancels that attempt before dispatch, never after it.
  const canLeavePin = state === 'pinning' && pending?.phase === 'preparing' && !pending.study;
  const generation = accountGeneration;
  const mountAccount = generation.current;
  useEffect(() => {
    if (!visible) return;
    let alive = true;
    void listContacts().then(rows => { if (alive && generation.current === mountAccount) setA2aContacts(rows); }).catch(() => undefined);
    return () => { alive = false; };
  }, [visible, mountAccount, generation]);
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
  const a2aContactsSelected = addressing.marks.some(mark => isA2AContactId(mark.id));
  const selectedAgentId = assistant.agent_id;
  const modelRecipient = agents.get(selectedAgentId) ?? { agent_id: selectedAgentId };
  const modelCatalog = useBotModelCatalog(modelRecipient, accountGeneration, visible);
  const selectedModel = models[selectedAgentId] ?? null;
  const effectiveModel = assistant.model_policy === 'locked' ? null : resolveBotModel(selectedModel, modelCatalog.options);
  const needsModel = !modelCatalog.external && modelCatalog.status === 'ready' && !modelCatalog.options.length && !modelCatalog.fallback;
  const modelBlocked = needsModel || (modelCatalog.status !== 'ready' && (!modelCatalog.external || !!selectedModel));
  const acceptedVisible = Boolean(acceptedMessage && hasTimelineMessage(acceptedMessage.cid, acceptedMessage.messageId));
  useLayoutEffect(() => {
    if (modelCatalog.status === 'ready' && selectedModel !== effectiveModel) {
      setModels(current => ({ ...current, [selectedAgentId]: effectiveModel }));
    }
  }, [effectiveModel, modelCatalog.status, selectedAgentId, selectedModel]);
  useLayoutEffect(() => {
    if (acceptedVisible || timelineReadFailed) setAcceptedMessage(null);
  }, [acceptedVisible, timelineReadFailed]);
  const locked = busy || Boolean(pending) || !available || assistant.enabled === false;
  const [voiceRange, setVoiceRange] = useState<Edit | null>(null);
  const commitDictation = useCallback((text: string) => {
    if (!voiceRange || generation.current !== mountAccount) return;
    const next = content.slice(0, voiceRange.start) + text + content.slice(voiceRange.end);
    const caret = voiceRange.start + text.length;
    setAddressing(editAddressing(content, next, addressing, caret));
    setContent(next);
    setVoiceRange({ start: caret, end: caret });
  }, [addressing, content, generation, mountAccount, voiceRange]);
  const voice = useBotVoice({ t, scopeKey: JSON.stringify([mountAccount, scopeKey, selectedAgentId]),
    disabled: locked || !visible, onText: commitDictation });
  const dictating = voice.active || voice.busy;
  const preview = dictating && voice.partial ? voiceRange : null;
  const displayText = preview ? content.slice(0, preview.start) + voice.partial + content.slice(preview.end) : content;
  const highlights: (Edit & { interim?: boolean })[] = preview
    ? [...shiftMentions(addressing.marks, preview, voice.partial.length),
      { start: preview.start, end: preview.start + voice.partial.length, interim: true }].sort((left, right) => left.start - right.start)
    : addressing.marks;

  function toggleVoice() {
    const field = input.current;
    if (!field || composing.current || voice.busy) return;
    if (!voice.active) setVoiceRange({ start: field.selectionStart, end: field.selectionEnd });
    field.focus({ preventScroll: true });
    voice.toggle();
  }

  const cancelVoice = useCallback(() => {
    voice.cancel();
    input.current?.focus({ preventScroll: true });
  }, [voice.cancel]);

  useLayoutEffect(() => {
    if (!dictating || !visible) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229
        || composing.current || document.querySelector('dialog[open], :popover-open')) return;
      event.preventDefault();
      cancelVoice();
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  }, [cancelVoice, dictating, visible]);

  useLayoutEffect(() => {
    const field = input.current;
    if (!voiceRange || !field) return;
    if (!dictating) {
      if (visible && !locked) field.setSelectionRange(voiceRange.start, voiceRange.end);
      setVoiceRange(null);
    } else if (preview) {
      const caret = preview.start + voice.partial.length;
      field.setSelectionRange(caret, caret);
      const layer = mirror.current;
      const phrase = layer?.querySelector('.composer-dictation');
      if (layer && phrase) {
        layer.scrollTop = field.scrollTop;
        const bounds = field.getBoundingClientRect();
        const bottom = phrase.getBoundingClientRect().bottom;
        if (bottom > bounds.bottom || bottom < bounds.top) field.scrollTop += bottom - bounds.bottom + 6;
      }
    }
    if (mirror.current) mirror.current.scrollTop = field.scrollTop;
  }, [dictating, locked, preview, visible, voice.partial, voiceRange]);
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
      if (!savedDraft && !saved.study) setContent(saved.content);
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
    supplement.dismiss();
    const draft = draftsByScope.get(scopeKey);
    if (!submitted.study && draft?.content.trim() === submitted.content) {
      draftsByScope.set(scopeKey, { ...draft, content: '', handle: null, selected: [], references: [], addressing: { members: [], marks: [] }, skillId: '' });
    }
    if (!mounted.current) return;
    setPending(null);
    if (!submitted.study) {
      setContent((current) => current.trim() === submitted.content ? '' : current);
      setDraftHandle(null);
      setSelected([]);
      setSkillId('');
      setAddressing({ members: [], marks: [] });
      setReferences([]);
      clearQuote();
    }
    setState('accepted');
    setError('');
    setAcceptedMessage(submitted.cid && messageId ? { cid: submitted.cid, messageId } : null);
    if (submitted.studyDelivery && submitted.cid && messageId)
      onStudyAccepted?.(submitted.cid, messageId, submitted.studyDelivery);
    refreshRef.current(submitted.cid);
  }, [scopeKey, clearQuote, onStudyAccepted]);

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
            byId.set(item.attachmentId, { name: item.name, attachmentId: item.attachmentId, revision: item.revision,
              ...(item.displayName ? { displayName: item.displayName } : {}),
              ...(item.kind ? { kind: item.kind } : {}),
              ...(typeof item.fileCount === 'number' ? { fileCount: item.fileCount } : {}) });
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

  const dropAttachments = useCallback(async (files: FileList | readonly File[]) => {
    const dropped = Array.from(files).filter(Boolean);
    const unavailableSpace = spaceId !== null && !spaces.some(space => space.space_id === spaceId);
    if (!dropped.length || !visible || locked || dictating || unavailableSpace || submitLock.current || activePicker.current) {
      return false;
    }
    const account = generation.current;
    const token = Symbol();
    activePicker.current = token;
    const isCurrent = () => mounted.current && account === generation.current
      && activePicker.current === token;
    setAttachState('picking');
    setAttachError('');
    try {
      const handle = await ensureDraft();
      if (!isCurrent()) return false;
      setDraftHandle(handle);
      const result = await importComposerDropped(handle, dropped);
      if (!isCurrent()) return false;
      setSelected((current) => {
        const byId = new Map(current.map((item) => [item.attachmentId, item]));
        for (const item of result.items) {
          if (typeof item.attachmentId === 'string' && item.attachmentId
            && typeof item.revision === 'string' && /^[a-f0-9]{64}$/.test(item.revision)) {
            byId.set(item.attachmentId, { name: item.name, attachmentId: item.attachmentId, revision: item.revision,
              ...(item.displayName ? { displayName: item.displayName } : {}),
              ...(item.kind ? { kind: item.kind } : {}),
              ...(typeof item.fileCount === 'number' ? { fileCount: item.fileCount } : {}) });
          }
        }
        return [...byId.values()];
      });
      if (result.errors.length) {
        setAttachError(result.errors.map((item) => `${item.name}: ${item.error}`).join(' · '));
      }
      if (result.items.length) {
        requestAnimationFrame(() => input.current?.focus({ preventScroll: true }));
      }
      return !result.errors.length && result.items.length > 0;
    } catch (cause) {
      if (isCurrent()) setAttachError(errorText(cause));
      return false;
    } finally {
      if (isCurrent()) {
        activePicker.current = null;
        setAttachState('idle');
      }
    }
  }, [dictating, ensureDraft, generation, locked, spaceId, spaces, visible]);



  const submit = useCallback(async (event?: React.FormEvent, job?: LibraryJob) => {
    event?.preventDefault();
    const text = job ? studyPrompt(job.action, t) : content.trim();
    const contactMarks = job ? [] : addressing.marks.filter(mark => isA2AContactId(mark.id));
    if (!visible || composing.current || submitLock.current || locked || voice.active || voice.busy || activePicker.current
      || pendingByScope.has(scopeKey) || (!job && (unavailableSkill || unavailableMember || (!hasTask && !contactMarks.length))) || picker) return;
    if (contactMarks.length) {
      const blocked = blockA2AComposition({
        contactMentions: contactMarks.length,
        localAgentMentions: addressing.members.length + addressing.marks.filter(mark => !isA2AContactId(mark.id)).length,
        attachments: selectedRef.current.length,
      });
      if (blocked) {
        setState('error');
        setError(t(`composer.a2a.blocked_${blocked}`));
        return;
      }
      const contactUserId = contactUserIdFromMention(contactMarks[0].id);
      const question = taskText(content, addressing.marks).trim();
      if (!question) { setState('error'); setError(t('composer.a2a.question_required')); return; }
      if (!contactUserId) return;
      const account = generation.current;
      const token = `a2a:${newRequestId()}`;
      submitLock.current = token;
      const current = () => mounted.current && account === generation.current && submitLock.current === token;
      setState('sending'); setError(''); setNotice(''); setAcceptedMessage(null);
      try {
        const prepared = await prepareContactConversation(contactUserId);
        if (!current()) return;
        if (!prepared.prepared) throw new Error(prepared.error);
        const result = await sendContactQuestion({ contactUserId, text: question, mode: 'new', requestId: prepared.requestId });
        if (!current()) return;
        if (!result.sent) throw new Error(result.error || 'a2a_send_failed');
        acceptedRef.current = false;
        accept({ phase: 'sending', requestId: prepared.requestId, assistantId: assistant.agent_id, spaceId,
          content: text, cid: result.conversationId });
        setNotice(t('composer.a2a.sent', 'Sent to the peer assistant.'));
      } catch (cause) {
        if (current()) { setState('error'); setError(t('composer.a2a.send_failed') + ': ' + errorText(cause)); }
      } finally {
        if (submitLock.current === token) submitLock.current = null;
      }
      return;
    }
    if (!job && !hasTask) return;
    if (modelBlocked || (!modelCatalog.external && modelCatalog.isPending())) return;
    if (!text) return;
    const account = generation.current;
    const submitted: PendingSubmission = {
      phase: 'preparing', study: !!job,
      requestId: newRequestId(),
      assistantId: assistant.agent_id,
      spaceId,
      content: text,
    };
    const draft = draftRef.current;
    let draftAttachments = draft?.assistantId === submitted.assistantId && draft.spaceId === submitted.spaceId && selectedRef.current.length
      ? { draftCid: draft.draftCid, bindingToken: draft.bindingToken, selected: selectedRef.current.map(({ name, revision, attachmentId }) => ({ name, revision, attachmentId })) }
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
    const intent: ComposerIntent = job ? { members: [], mentions: [], externalMember: false, executionConfig: effectiveModel ?? undefined } : {
      ...(quote ? { quote: { source_cid: quote.source_cid, source_msg_id: quote.source_msg_id } } : {}),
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
      if (job) {
        // An independent draft keeps unsent text, files, mentions and skills out of this task.
        const handle = await createComposerDraft(assistant.agent_id, spaceId);
        const items: DraftEntry[] = [];
        for (const file of job.files) {
          if (!current()) return;
          const result = await attachLibraryFile(handle, file);
          if (file.revision && result.items[0].revision !== file.revision) {
            throw new Error(t('rendererNext.kb.sourceChanged'));
          }
          items.push(...result.items);
        }
        if (!current()) return;
        submitted.studyDelivery = { account, botId: assistant.agent_id, space: spaceId, action: job.action,
          files: job.files.map((file,i) => ({...file,revision:items[i].revision})) };
        draftAttachments = { draftCid:handle.draftCid, bindingToken:handle.bindingToken, selected:items };
      }
      const receipt = await pinComposerSubmission(submitted.requestId, text, {
        assistantId: submitted.assistantId,
        spaceId: submitted.spaceId,
        branchCid,
      }, draftAttachments, intent);
      if (!current()) return;
      if (!receipt || receipt.requestId !== submitted.requestId || !receipt.cid || (branchCid && branchCid !== receipt.cid)
        || !Array.isArray(receipt.attachments)) {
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
      let continuationModelLocked = false;
      let continuationLockedText = '';
      let disconnected = false;
      activity = onExecutionStart?.(receipt.cid);
      const handle = sendComposerStream(receipt.cid, text, submitted.requestId, receipt.attachments, (event) => {
        if (account !== generation.current) return;
        if (event?.type === 'error') {
          disconnected = true;
          if (event.text === 'E_COMPOSER_REFERENCE_INVALID') invalidReference = true;
          if (event.code === RUNTIME_CONTINUATION_MODEL_LOCKED_CODE) {
            continuationModelLocked = true;
            continuationLockedText = typeof event.text === 'string' ? event.text : '';
          }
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
      if (submitLock.current !== submitted.requestId) return;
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
        if (!acceptedByEvent && !continuationModelLocked) throw error;
        return null;
      });
      if (account !== generation.current || submitLock.current !== submitted.requestId) return;
      if (status?.requestId === submitted.requestId && status.cid === submitted.cid && status.claim?.state === 'accepted') {
        activity?.recover(status);
        accept(submitted, status.claim.messageId);
        return;
      }
      if (acceptedByEvent) return;
      if (continuationModelLocked) {
        // Q3B: after the receipt check above, this exact pre-write rejection
        // is the one case where the current draft may be unlocked instead of
        // staying locked for a lost acknowledgement. A stale response from
        // another attempt must not clear newer pending.
        if (pendingByScope.get(scopeKey)?.requestId !== submitted.requestId) return;
        pendingByScope.delete(scopeKey);
        if (mounted.current) {
          setPending(null);
          setState('error');
          // Use the host's localized remedy only when the catalog actually
          // exposes the configured default option; otherwise point the user
          // at model configuration instead of advertising an unavailable option.
          setError(continuationLockedText
            && modelCatalog.status === 'ready'
            && !modelCatalog.external
            && modelCatalog.options.some(option => option.configuredDefault)
            ? continuationLockedText : t('rendererNext.session.modelHint'));
        }
        return;
      }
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
      setError(cause instanceof Error && 'code' in cause && (cause.code === 'E_PERSONAL_BOT_THREAD_CHANGED'
       )
        ? t('rendererNext.session.changed') : errorText(cause));
    } finally {
      activity?.end();
      if (submitLock.current === submitted.requestId) submitLock.current = null;
    }
  }, [accept, assistant.agent_id, addressing, references, quote, branchCid, content, effectiveModel, generation, locked, modelBlocked, modelCatalog, onExecutionStart, onWorkspaceDenied, scopeKey,
    chosen, unavailableMember, hasTask, picker, selectedSkill, spaceId, t, unavailableSkill, visible, voice.active, voice.busy]);

  const sources = selected.flatMap(item => item.source ? [{...item.source,revision:item.revision}] : []);
  const addLibrary = useCallback(async (files: LibraryFile[]) => {
    if (activePicker.current || submitLock.current || locked) return;
    const token = Symbol();
    activePicker.current = token;
    const valid = () => mounted.current && generation.current === mountAccount && activePicker.current === token;
    setAttachState('picking');
    setAttachError('');
    try {
      const handle = await ensureDraft();
      if (!valid()) return;
      setDraftHandle(handle);
      const added: (DraftEntry & {source:LibraryFile})[] = [];
      for (const source of files) {
        if (selectedRef.current.some(item => item.source?.path === source.path && item.source.spaceId === source.spaceId)) continue;
        const { items } = await attachLibraryFile(handle,source);
        if (!valid()) return;
        added.push(...items.map(item=>({...item,source})));
      }
      setSelected(old=>[...old,...added]);
      input.current?.focus();
    } catch (cause) {
      if (valid()) setAttachError(errorText(cause));
    } finally {
      if (valid()) {activePicker.current=null;setAttachState('idle');}
    }
  },[generation,mountAccount,locked,ensureDraft]);
  useLayoutEffect(()=>{
    if (!delivery || delivery === deliverySeen.current || !visible || delivery.account !== generation.current ||
      delivery.botId !== assistant.agent_id || delivery.space !== spaceId) return;
    if (delivery.action !== 'attach' && modelCatalog.status === 'loading') return;
    deliverySeen.current = delivery;
    consumed?.();
    if (locked || picker || composing.current || voice.active || voice.busy || activePicker.current || submitLock.current ||
      (delivery.action !== 'attach' && (modelBlocked || (!modelCatalog.external && modelCatalog.isPending())))) {
      setAttachError(t('libraryBot.retry'));
      return;
    }
    if (delivery.action === 'attach') void addLibrary(delivery.files);
    else void submit(undefined,delivery);
  },[delivery,visible,generation,assistant.agent_id,spaceId,locked,modelCatalog,modelBlocked,addLibrary,consumed,submit,t,picker,voice.active,voice.busy]);

  const missingTarget = spaceId !== null && !spaces.some(space => space.space_id === spaceId);
  const disabled = locked || dictating;
  const supplementTarget = activeTurn && activeTurn.actorId !== assistant.agent_id && visible && !quote && !picker
    && !addressing.members.length && !selected.length && !references.length && !skillId
    && collaborators.some(row => row.agentId === activeTurn.actorId && row.selectable)
    ? agents.get(activeTurn.actorId) : undefined;
  const canAcceptDrop = useCallback(
    () => Boolean(visible && !disabled && !missingTarget && !submitLock.current && !activePicker.current),
    [disabled, missingTarget, visible],
  );
  useLayoutEffect(() => {
    if (!visible || disabled || missingTarget) setDragOver(false);
  }, [disabled, missingTarget, visible]);
  useImperativeHandle(libraryTarget, () => ({
    attach: pickAttachments,
    canAcceptDrop,
    dropFiles: dropAttachments,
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
  }), [addressing, canAcceptDrop, content, disabled, dropAttachments, generation, missingTarget, mountAccount, pickAttachments, visible]);
  const sending = state === 'sending' || state === 'pinning';
  const sendLabel = sending ? t('composer.sending', '发送中…') : t('composer.send', '发送');
  const attachLabel = t('rendererNext.workspaces.attach', '添加附件');
  const voiceLabel = voice.active ? t('chat.stt.stop_title') : t('chat.stt.title');
  const voiceStatus = voice.phase === 'starting' ? t('chat.stt.starting')
    : voice.phase === 'stopping' ? t('chat.stt.finishing') : t('chat.stt.listening');
  const workspaceLabel = t('sidebar.workspace', '工作空间');
  const defaultSpaceLabel = t('personal_bot.default_space');
  const workspaceName = spaces.find(space => space.space_id === spaceId)?.name
    ?? (missingTarget ? t('rendererNext.spacesLoading', '正在读取空间列表…') : defaultSpaceLabel);
  const allLabel = t('rendererNext.workspaces.allHistory');
  const generalLabel = t('mainBot.generalChat', '普通对话');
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
    if (voice.feedback) voice.clearFeedback();
    if (notice) setNotice('');
    const next = editAddressing(content, field.value, addressing, field.selectionStart);
    if (!field.value) supplement.dismiss();
    setContent(field.value);
    setAddressing(next);
    if (!composing.current) updateMention(field, next);
  }

  function chooseRecipient(id: string, name: string) {
    if (!picker) return;
    const checked = isA2AContactId(id) || picker.mode === 'mentions'
      ? addressing.marks.some(mark => mark.id === id) : addressing.members.includes(id);
    if (checked) {
      const next = removeMember(content, addressing, id);
      setAddressing(next.addressing);
      setContent(next.text);
      setPicker({ ...picker, start: next.text.length, end: next.text.length, query: '' });
      return;
    }
    if (isA2AContactId(id) && addressing.marks.some(mark => isA2AContactId(mark.id))) {
      setState('error'); setError(t('composer.a2a.blocked_many_contacts'));
      return;
    }
    if (!isA2AContactId(id) && id !== assistant.agent_id && !addressing.members.includes(id) && addressing.members.length >= 19) {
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
    if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current || dictating) return;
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
    <form id="react-composer-form" className="composer" hidden={!visible} onSubmit={(event) => void submit(event)}
      onDragOver={(event) => {
        if (!hasDroppedFiles(event.dataTransfer) || !canAcceptDrop()) return;
        event.preventDefault();
        event.dataTransfer.dropEffect = 'copy';
        if (!dragOver) setDragOver(true);
      }}
      onDragLeave={(event) => {
        if (leftDropBoundary(event.currentTarget, event.relatedTarget)) setDragOver(false);
      }}
      onDrop={(event) => {
        if (!hasDroppedFiles(event.dataTransfer) || !canAcceptDrop()) return;
        event.preventDefault();
        setDragOver(false);
        const files = readDroppedFiles(event.dataTransfer);
        if (files.length) void dropAttachments(files);
      }}>
      <div className={dragOver ? 'composer-card is-drag-over' : 'composer-card'} data-composer-drop-active={dragOver || undefined}>
        {showLibrary && visible && <LibraryPicker t={t} spaceId={spaceId} close={()=>setShowLibrary(false)}
          confirm={files=>{setShowLibrary(false);void addLibrary(files);}}/>}
        {!!sources.length && <LibraryActions composer t={t} files={sources} disabled={disabled || modelBlocked}
          send={job=>void submit(undefined,job)}/>}
        {needsModel && <div className="bot-model-setup" role="status">
          <span>{t('rendererNext.session.modelHint')}</span>
          <SharedButton label={t('rendererNext.session.configure')} role="secondary" size="sm" icon="settings"
            attrs={{ 'data-bot-configure-model': '' }} disabled={disabled} onClick={onConfigureModel} />
        </div>}
        {(attachError || selected.length > 0) && <div className="composer-attachments">
          {attachError && <p className="plugin-install-error" role="alert" data-composer-attachment-error>{attachError}</p>}
          {selected.length > 0 && (
            <ul className="composer-attachment-list">
              {selected.map((item) => (
                <li key={item.attachmentId} data-composer-attachment-id={item.attachmentId}
                  data-composer-attachment-kind={item.kind === 'folder' ? 'folder' : undefined}>
                  <span>{attachmentDisplayLabel(item)}</span>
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
        {(references.length > 0 || skillId || quote) && <div className="composer-refs">
          {quote && <SharedButton icon="x" role="ghost" label={t('groups.reply') + ' · ' + quote.text} disabled={locked} onClick={clearQuote} />}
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
          {dictating && <span className="sr-only" role="status">{voiceStatus}</span>}
          {!!highlights.length && <div className="composer-mention-mirror" ref={mirror} aria-hidden="true">
            {highlights.map((mark, index) => <span key={mark.start}>
              {displayText.slice(highlights[index - 1]?.end ?? 0, mark.start)}<span className={mark.interim ? 'composer-dictation' : 'composer-mention-text'}>{displayText.slice(mark.start, mark.end)}</span>
            </span>)}{displayText.slice(highlights.at(-1)?.end)}{'\u200b'}
          </div>}
          <textarea id="react-composer-input" ref={input} data-composer-input value={displayText} readOnly={dictating}
            onChange={event => changeText(event.target)}
            onScroll={event => { if (mirror.current) mirror.current.scrollTop = event.currentTarget.scrollTop; }}
            onCompositionStart={() => { composing.current = true; }}
            onCompositionEnd={event => { composing.current = false; changeText(event.currentTarget); }}
            onKeyDown={onKeyDown}
            placeholder={dictating ? voiceStatus : t('rendererNext.workspaces.inputPlaceholder', '输入消息…')}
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
                {!modelCatalog.external && <SharedButton role="ghost" className="text-button"
                  label={t('rendererNext.browser.open')} attrs={{ 'data-composer-browser': '' }}
                  disabled={disabled || !!addressing.members.length || !!addressing.marks.length || !!skillId || !!selectedModel}
                  onClick={() => {
                    if (attachmentMenu.current) attachmentMenu.current.open = false;
                    const prefix = t('rendererNext.browser.open') + ' ';
                    if (!content.startsWith(prefix)) setContent(prefix + content);
                    requestAnimationFrame(() => {
                      input.current?.focus();
                      input.current?.setSelectionRange(prefix.length, prefix.length);
                    });
                  }} />}
                <SharedButton role="ghost" icon="book-open" label={t('libraryBot.pick')} disabled={disabled}
                  attrs={{'data-composer-library':true}} onClick={()=>{if(attachmentMenu.current) attachmentMenu.current.open=false;setShowLibrary(true);}}/>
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
              <span className="composer-space-name" aria-hidden="true">{workspaceSelection === 'all' && !spaceId ? generalLabel : workspaceName}</span>
              <Icon name="chevron-down" />
              <Field kind="select" id="react-composer-target-space" value={workspaceSelection} ariaLabel={workspaceLabel}
                attrs={{ 'data-composer-target-space': '',
                  'aria-description': workspaceSelection === 'all' ? targetLabel : undefined,
                  title: workspaceSelection === 'all' ? allLabel + ' · ' + targetLabel : workspaceName }}
                disabled={Boolean(branchCid) || dictating || ((busy || Boolean(pending)) && !canLeavePin)}
                onChange={value => {
                  if (value === ':add-space') onAddSpace?.();
                  else onSpaceChange(value);
                }}
                options={[{ value: 'all', label: generalLabel + ' · ' + allLabel }, { value: 'default', label: defaultSpaceLabel },
                  ...spaces.map(space => ({ value: space.space_id, label: space.name })),
                  ...(onAddSpace ? [{ value: ':add-space', label: t('rendererNext.workspaces.addSpace'), disabled: canLeavePin }] : [])]} />
            </label>
          </div>
          <div className="composer-tool-group">
            <BotModelPicker t={t} recipient={modelRecipient} catalog={modelCatalog} disabled={disabled}
              modelPolicy={assistant.model_policy}
              value={modelCatalog.status === 'ready' ? effectiveModel : selectedModel}
              onChange={value => setModels(current => ({ ...current, [selectedAgentId]: value }))} />
            {dictating && <SharedButton role="ghost" size="sm" label={t('chat.stt.cancel')}
              attrs={{ 'data-composer-voice-cancel': '', 'aria-keyshortcuts': 'Escape' }} onClick={cancelVoice} />}
            <button type="button" className="composer-tool-button" aria-label={voice.busy ? voiceStatus : voiceLabel}
              title={voice.active ? t('chat.stt.stop_hint') : voice.busy ? voiceStatus : voiceLabel}
              aria-pressed={voice.active} data-composer-voice disabled={locked || voice.busy} onClick={toggleVoice}>
              <Icon name={voice.busy ? 'loader' : 'mic'} />
            </button>
            {activeTurn && supplementTarget && !isExternalModelRecipient(supplementTarget) &&
              <SharedButton role="ghost" size="sm" label={t('groups.steer') + ' · ' + supplementTarget.name}
                attrs={{ 'data-composer-steer': '' }} disabled={disabled || !content.trim() || content.trim().length > 4000}
                onClick={() => {
                  // The initial send owns submitLock until the stream closes.
                  // A supplement uses its own idempotent request on that stream.
                  if (!composing.current && !activePicker.current) void supplement.send(activeTurn);
                }} />}
            <button type="submit" className="composer-tool-button" aria-label={sendLabel} title={sendLabel}
              data-composer-send disabled={disabled || (!a2aContactsSelected && modelBlocked) || (!hasTask && !a2aContactsSelected) || unavailableSkill || unavailableMember}>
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
            agents={agents} collaborators={collaborators} contacts={a2aContacts} addressing={addressing} onMember={chooseRecipient}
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
        {supplement.status && <span role="status" data-composer-steer-status>{t(supplement.status)}</span>}
        {supplement.drafts.some(draft => draft.requestId !== supplement.activeDraftId) && <span className="composer-steer-drafts">
          {supplement.drafts.filter(draft => draft.requestId !== supplement.activeDraftId).map(draft =>
            <SharedButton key={draft.requestId} role="ghost" size="sm"
              label={draft.content.length > 36 ? draft.content.slice(0, 36) + '…' : draft.content}
              attrs={{ 'data-composer-steer-draft': draft.requestId, 'aria-label': draft.content }}
              disabled={disabled} onClick={() => supplement.choose(draft.requestId)} />)}
        </span>}
        {unavailableMember && <span role="alert">{t('rendererNext.workspaces.recipientUnavailable')}</span>}
        {addressing.marks.length > 0 && !hasTask && <span>{t('composer.members.need_task')}</span>}
        {a2aContactsSelected && !hasTask && <span role="status">{t('composer.a2a.question_required')}</span>}
        {attachState === 'picking' && <span role="status" data-composer-attachment-status>{t('composer.attaching', '正在选择附件…')}</span>}
        {voice.feedback && <span role={voice.isError ? 'alert' : 'status'} data-composer-voice-feedback>{voice.feedback}</span>}
        {state === 'unconfirmed' && (
          <span role="alert" data-composer-status="unconfirmed">
            {error || notice}
            {pending && <button type="button" className="text-button" data-composer-query onClick={() => void queryPending()}>{t('composer.query', '查询发送状态')}</button>}
          </span>
        )}
        {state === 'referenceInvalid' &&
          <span role="alert" data-composer-status="error">{t('rendererNext.collab.referenceInvalid')}</span>}
        {state === 'error' && <span role="alert" data-composer-status="error">{error}</span>}
        {state === 'accepted' && notice && <span role="status" data-composer-a2a-sent>{notice}</span>}
      </div>
    </form>
  );
}

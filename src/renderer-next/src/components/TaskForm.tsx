import { Checkbox, SharedButton } from './SharedFormControls';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ThreadTask } from '../api/directory';
import { continuePersonalTask, readPersonalTaskContinuation } from '../api/continuation';
import { pickTaskDirectory, pickTaskFiles, readTaskFormHistory, uploadTaskAttachment, type TaskFormField, type TaskFormMessage } from '../api/taskForm';
import type { PersonalBotThreadContinuationInput, PersonalBotThreadContinuationResult } from '../../../shared/personal-bot-thread-contract';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';

type T = ReturnType<typeof useI18n>['t'];
type LoadState = 'loading' | 'ready' | 'error' | 'submitted' | 'unsupported' | 'unavailable';
type SubmitState = 'idle' | 'submitting' | 'accepted' | 'unconfirmed' | 'unavailable' | 'error';
type BeginFieldOperation = () => { isCurrent: () => boolean; end: () => void } | null;

interface WaitingDescriptor {
  who?: string;
  what?: string;
  entry?: string;
  taskId?: string;
  messageId?: string;
  formId?: string;
  requestId?: string;
  gateId?: string;
}

const SUPPORTED = new Set(['text', 'textarea', 'number', 'boolean', 'select', 'multiselect', 'file', 'directory']);
const pendingByTask = new Map<string, PersonalBotThreadContinuationInput>();
const formDrafts = new Map<string, Record<string, unknown>>();
const MAX_FORM_DRAFTS = 24;
export function clearTaskFormPending(): void {
  pendingByTask.clear();
  formDrafts.clear();
}

function descriptorFor(task: ThreadTask): WaitingDescriptor | null {
  const waiting = (task as ThreadTask & { waitingFor?: WaitingDescriptor }).waitingFor;
  return waiting || null;
}

function isFormWait(task: ThreadTask, waiting: WaitingDescriptor | null): boolean {
  if (!waiting || waiting.who !== 'user' || waiting.taskId !== task.id || task.status !== 'waiting_user') return false;
  if (waiting.entry === 'review-gate' || waiting.what === 'approval') return false;
  return (waiting.entry === 'native-form' || waiting.what === 'form')
    && typeof waiting.messageId === 'string' && typeof waiting.formId === 'string';
}

function newRequestId(): string {
  return `req-form-${crypto.randomUUID()}`;
}

function matchingAcceptance(result: PersonalBotThreadContinuationResult, payload: PersonalBotThreadContinuationInput): boolean {
  return (result.action === 'direct-native-form' || result.action === 'group-form') && result.accepted
    && result.requestId === payload.requestId && result.taskId === payload.taskId
    && result.cid === payload.cid && result.runId === payload.runId && result.assistantId === payload.assistantId
    && result.spaceId === payload.spaceId && result.projectId === payload.projectId;
}

function initialValue(field: TaskFormField): unknown {
  if (field.type === 'boolean') return typeof field.default === 'boolean' ? field.default : false;
  if (field.type === 'number') return typeof field.default === 'number' ? field.default : '';
  if (field.type === 'multiselect') return Array.isArray(field.default) ? field.default.filter((v): v is string => typeof v === 'string') : [];
  if (field.type === 'select') {
    return field.options?.some(option => option.value === field.default) ? field.default : '';
  }
  if (field.type === 'file') {
    if (field.multiple) return Array.isArray(field.default) ? field.default.filter((value): value is string => typeof value === 'string' && value.length > 0) : [];
    return typeof field.default === 'string' ? field.default : '';
  }
  return typeof field.default === 'string' ? field.default : '';
}

function reasonLabel(t: T, reason: string): string {
  const labels: Record<string, string> = {
    invalid_request: '请求内容不完整。',
    source_unavailable: '原任务来源已不可用。',
    scope_conflict: '原任务空间或助手的读取范围已变化。',
    task_not_resumable: '原任务当前不可续办。',
    confirmation_required: '该任务需要原确认表单。',
    confirmation_unavailable: '原确认表单已失效或来源不匹配。',
    request_conflict: '同一请求 ID 的内容已发生变化。',
    receipt_unavailable: '暂未找到接受回执。',
  };
  return t(`composer.form_reason.${reason}`, labels[reason] || reason);
}

function validValues(fields: TaskFormField[], values: Record<string, unknown>): string | null {
  for (const field of fields) {
    const value = values[field.id];
    if (!field.required) continue;
    if (field.type === 'boolean') continue;
    if (field.type === 'number') {
      if (value === '' || value === undefined || value === null || !Number.isFinite(Number(value))) return field.label || field.id;
    } else if (field.type === 'multiselect' || (field.type === 'file' && field.multiple)) {
      if (!Array.isArray(value) || !value.length) return field.label || field.id;
    } else if (typeof value !== 'string' || !value.trim()) {
      return field.label || field.id;
    }
  }
  return null;
}

export function TaskForm({ task, assistantId, t, accountGeneration, onAccepted, onCancel, onLayoutChange, inline = false }: {
  task: ThreadTask;
  assistantId: string;
  t: T;
  accountGeneration: { current: number };
  onAccepted: () => void;
  onCancel?: () => Promise<void> | void;
  onLayoutChange?: () => void;
  inline?: boolean;
}) {
  const waiting = descriptorFor(task);
  const eligible = isFormWait(task, waiting);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const [source, setSource] = useState<TaskFormMessage | null>(null);
  const [loadError, setLoadError] = useState('');
  const [unsupported, setUnsupported] = useState<TaskFormField[]>([]);
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [pending, setPending] = useState(() => pendingByTask.get(task.id) ?? null);
  const [submitState, setSubmitState] = useState<SubmitState>(pending ? 'unconfirmed' : 'idle');
  const [submitError, setSubmitError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [fieldBusy, setFieldBusy] = useState(false);
  const fieldOperation = useRef<symbol | null>(null);
  const request = useRef(0);
  const lock = useRef(false);
  const mounted = useRef(true);
  const refreshRef = useRef(onAccepted);
  const translateRef = useRef(t);
  const accountAtMount = useRef(accountGeneration.current);
  useLayoutEffect(() => { refreshRef.current = onAccepted; }, [onAccepted]);
  useLayoutEffect(() => { translateRef.current = t; }, [t]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; request.current += 1; };
  }, []);

  // The original fields and the submission feedback arrive after the
  // message row. Let the timeline follow only if the reader was at the end.
  useLayoutEffect(() => { onLayoutChange?.(); }, [onLayoutChange, loadState, submitState]);

  const sourceKey = JSON.stringify([assistantId, task.id, task.cid, task.spaceId, task.projectId, task.runId, waiting?.messageId, waiting?.formId]);
  const formIdentity = eligible && loadState === 'ready' && source?.id === waiting?.messageId
    && source?.form?.form_id === waiting?.formId ? sourceKey : null;
  const currentForm = useRef<string | null>(null);
  useLayoutEffect(() => {
    currentForm.current = formIdentity;
    setFieldBusy(false);
    return () => {
      currentForm.current = null;
      fieldOperation.current = null;
    };
  }, [formIdentity]);
  const isCurrentForm = useCallback(() => formIdentity !== null && currentForm.current === formIdentity
    && accountAtMount.current === accountGeneration.current, [accountGeneration, formIdentity]);

  const setFieldValue = useCallback((fieldId: string, value: unknown) => {
    if (!formIdentity || !isCurrentForm()) return;
    const draft = { ...formDrafts.get(formIdentity), [fieldId]: value };
    formDrafts.delete(formIdentity);
    formDrafts.set(formIdentity, draft);
    if (formDrafts.size > MAX_FORM_DRAFTS) {
      const oldest = formDrafts.keys().next().value;
      if (oldest) formDrafts.delete(oldest);
    }
    setValues(current => ({ ...current, [fieldId]: value }));
  }, [formIdentity, isCurrentForm]);

  const beginFieldOperation = useCallback<BeginFieldOperation>(() => {
    if (!isCurrentForm() || lock.current || pending || fieldOperation.current) return null;
    const operation = Symbol();
    fieldOperation.current = operation;
    setFieldBusy(true);
    return {
      isCurrent: () => fieldOperation.current === operation && isCurrentForm(),
      end: () => {
        if (fieldOperation.current !== operation) return;
        fieldOperation.current = null;
        if (isCurrentForm()) setFieldBusy(false);
      },
    };
  }, [isCurrentForm, pending]);

  const load = useCallback(async () => {
    if (!eligible || !waiting?.messageId || !waiting.formId) return;
    const current = ++request.current;
    const account = accountGeneration.current;
    setLoadState('loading');
    setLoadError('');
    setUnsupported([]);
    try {
      const result = await readTaskFormHistory(task.cid, task.projectId ?? null, waiting.messageId);
      if (!mounted.current || current !== request.current || account !== accountGeneration.current) return;
      const conversation = result.conversation;
      if (conversation.conversation_id !== task.cid || conversation.personal_bot_agent_id !== assistantId
        || (conversation.space_id ?? null) !== (task.spaceId ?? null)
        || (conversation.project_id ?? null) !== (task.projectId ?? null)) {
        throw new Error(translateRef.current('composer.form_source_changed', '原会话、空间或项目与任务描述不一致。'));
      }
      const matches = result.history;
      if (matches.length !== 1) throw new Error(translateRef.current('composer.form_source_missing', '原表单消息不在可读取窗口或来源不唯一。'));
      const message = matches[0];
      const form = message.form;
      if (!form || form.form_id !== waiting.formId || message.from !== form.agent_id
        || message.deleted_at || message.dispatch || !message.turn_end
        || (task.runId && message.run_id !== task.runId)
        || (task.executionKind === 'cogseed-native'
          ? message.native_form_owner?.taskId !== task.id
          : message.native_form_owner || !task.parentTaskId)) {
        throw new Error(translateRef.current('composer.form_source_changed', '原表单的会话、运行或任务归属已变化。'));
      }
      setSource(message);
      const unsupportedFields = form.fields.filter((field) => !SUPPORTED.has(field.type));
      if (unsupportedFields.length) {
        setUnsupported(unsupportedFields);
        setLoadState('unsupported');
        return;
      }
      if (form.submitted) {
        formDrafts.delete(sourceKey);
        setLoadState('submitted');
        return;
      }
      const draft = formDrafts.get(sourceKey);
      setValues(Object.fromEntries(form.fields.map(field => [
        field.id, draft && Object.hasOwn(draft, field.id) ? draft[field.id] : initialValue(field),
      ])));
      setLoadState('ready');
    } catch (cause) {
      if (!mounted.current || current !== request.current || account !== accountGeneration.current) return;
      setSource(null);
      setLoadError(cause instanceof Error ? cause.message : String(cause));
      setLoadState('error');
    }
  }, [accountGeneration, assistantId, eligible, sourceKey, task.cid, task.executionKind, task.id, task.parentTaskId, task.projectId, task.runId, task.spaceId, waiting?.formId, waiting?.messageId]);

  useEffect(() => {
    if (eligible) void load();
    else setLoadState('unavailable');
  }, [eligible, load]);

  const makePayload = useCallback((requestId: string): PersonalBotThreadContinuationInput => ({
    requestId,
    taskId: task.id,
    ...(task.runId ? { runId: task.runId } : {}),
    cid: task.cid,
    assistantId,
    spaceId: task.spaceId,
    projectId: task.projectId ?? null,
    confirmation: {
      messageId: waiting!.messageId!,
      formId: waiting!.formId!,
      values,
    },
  }), [assistantId, task.cid, task.id, task.projectId, task.runId, task.spaceId, values, waiting]);

  const accept = useCallback(() => {
    formDrafts.delete(sourceKey);
    pendingByTask.delete(task.id);
    setPending(null);
    setValues({});
    setSubmitState('accepted');
    setSubmitError('');
    refreshRef.current();
  }, [sourceKey, task.id]);

  const submit = useCallback(async () => {
    if (!eligible || !source || !waiting || lock.current || pending || fieldOperation.current) return;
    if (!isCurrentForm()) return;
    const missing = validValues(source.form?.fields || [], values);
    if (missing) {
      setSubmitError(t('composer.form_required', '请填写必填字段：{field}', { field: missing }));
      return;
    }
    const account = accountGeneration.current;
    const payload = makePayload(newRequestId());
    lock.current = true;
    setSubmitState('submitting');
    setSubmitError('');
    setPending(payload);
    pendingByTask.set(task.id, payload);
    try {
      const result = await continuePersonalTask(payload);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (matchingAcceptance(result, payload)) {
        accept();
        return;
      }
      if (result.action === 'unavailable') {
        if (result.reason === 'receipt_unavailable') {
          setSubmitState('unconfirmed');
          setSubmitError(reasonLabel(t, result.reason));
        } else {
          pendingByTask.delete(task.id);
          setPending(null);
          setSubmitState('unavailable');
          setSubmitError(reasonLabel(t, result.reason));
        }
        return;
      }
      setSubmitState('unconfirmed');
      setSubmitError(t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。'));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setSubmitState('error');
        setSubmitError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && account === accountGeneration.current) lock.current = false;
    }
  }, [accept, accountGeneration, eligible, isCurrentForm, makePayload, pending, source, t, values, waiting]);

  const query = useCallback(async () => {
    if (!pending || lock.current) return;
    const account = accountGeneration.current;
    lock.current = true;
    setSubmitState('submitting');
    setSubmitError('');
    try {
      const result: PersonalBotThreadContinuationResult = await readPersonalTaskContinuation(pending);
      if (!mounted.current || account !== accountGeneration.current) return;
      if (matchingAcceptance(result, pending)) {
        accept();
        return;
      }
      if (result.action === 'unavailable') {
        if (result.reason === 'receipt_unavailable') {
          setSubmitState('unconfirmed');
          setSubmitError(reasonLabel(t, result.reason));
        } else {
          pendingByTask.delete(task.id);
          setPending(null);
          setSubmitState('unavailable');
          setSubmitError(reasonLabel(t, result.reason));
        }
        return;
      }
      setSubmitState('unconfirmed');
      setSubmitError(t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。'));
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setSubmitState('error');
        setSubmitError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && account === accountGeneration.current) lock.current = false;
    }
  }, [accept, accountGeneration, pending, t]);

  const cancel = useCallback(async () => {
    if (!onCancel || cancelling || lock.current || submitState === 'submitting' || Boolean(pending) || fieldOperation.current) return;
    const account = accountGeneration.current;
    lock.current = true;
    setCancelling(true);
    setSubmitError('');
    try {
      await onCancel();
      if (!mounted.current || account !== accountGeneration.current) return;
      formDrafts.delete(sourceKey);
      pendingByTask.delete(task.id);
      setPending(null);
    } catch (cause) {
      if (mounted.current && account === accountGeneration.current) {
        setSubmitState('error');
        setSubmitError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (mounted.current && account === accountGeneration.current) {
        lock.current = false;
        setCancelling(false);
      }
    }
  }, [accountGeneration, cancelling, onCancel, pending, sourceKey, submitState, task.id]);

  if (!eligible && !pending) return null;

  const sourceLabel = waiting
    ? `conversation ${task.cid} · message ${waiting.messageId} · form ${waiting.formId}`
    : '';
  const incompleteRequired = source?.form ? validValues(source.form.fields, values) : null;

  return (
    <section className="task-form" data-task-form={task.id} aria-label={t('composer.form_title', '任务表单')}>
      <div className="task-form-head">
        <strong>{t('composer.form_waiting', '原任务等待表单')}</strong>
      </div>
      {loadState === 'loading' && <div className="state-row" role="status"><Icon name="loader" />{t('composer.form_loading', '正在读取原表单…')}</div>}
      {loadState === 'error' && (
        <div className="state-card plugin-error" role="alert" data-task-form-status="unavailable">
          <Icon name="x-circle" />
          <div><strong>{t('composer.form_unavailable', '原表单来源不可用')}</strong><p>{loadError}</p></div>
          <button type="button" className="text-button" disabled={cancelling} onClick={() => void load()}>{t('rendererNext.retry', '重试')}</button>
          {onCancel && (
            <button type="button" className="secondary-button" data-task-form-cancel
              disabled={submitState === 'submitting' || cancelling || Boolean(pending) || fieldBusy} onClick={() => void cancel()}>
              {cancelling ? t('composer.form_cancelling', '正在取消…') : t('common.cancel', '取消')}
            </button>
          )}
        </div>
      )}
      {loadState === 'unsupported' && (
        <div className="state-card plugin-error" role="alert" data-task-form-status="unsupported">
          <Icon name="x-circle" />
          <div>
            <strong>{t('composer.form_unsupported', '此表单包含暂未接入的字段')}</strong>
            <p>{unsupported.map((field) => `${field.label || field.id} (${field.type})`).join(', ')}</p>
            {sourceLabel && (
              <details className="task-form-tech-details" data-task-form-source>
                <summary>{t('rendererNext.taskDetails', '查看详情')}</summary>
                <code>{sourceLabel}</code>
              </details>
            )}
          </div>
          {onCancel && (
            <button type="button" className="secondary-button" data-task-form-cancel
              disabled={submitState === 'submitting' || cancelling || Boolean(pending) || fieldBusy} onClick={() => void cancel()}>
              {cancelling ? t('composer.form_cancelling', '正在取消…') : t('common.cancel', '取消')}
            </button>
          )}
        </div>
      )}
      {loadState === 'submitted' && (
        <div className="state-card" role="status" data-task-form-status="submitted">
          <Icon name="check-circle" />
          <div><strong>{t('composer.form_submitted', '该表单已提交')}</strong><p>{t('composer.form_submitted_hint', '不会重复提交；请等待原任务回执。')}</p></div>
        </div>
      )}
      {formIdentity && source?.form && (
        <>
          {source.form.fields.map((field) => (
            <div className="task-form-field" key={`${formIdentity}:${field.id}`} data-task-form-field={field.id}>
              <label htmlFor={`task-form-${task.id}-${field.id}`}>{field.label || field.id}{field.required ? ' *' : ''}</label>
              {field.description && <p className="plugin-install-hint">{field.description}</p>}
              <FormInput field={field} values={values} setValue={setFieldValue} disabled={submitState === 'submitting' || cancelling || Boolean(pending)}
                fieldBusy={fieldBusy} beginFieldOperation={beginFieldOperation} cid={task.cid} taskId={task.id} t={t} />
            </div>
          ))}
          <div className="task-form-actions">
            <button type="button" className="primary-button" data-task-form-submit
              disabled={submitState === 'submitting' || cancelling || Boolean(pending) || fieldBusy || Boolean(incompleteRequired)} onClick={() => void submit()}>
              {submitState === 'submitting' ? t('composer.continue_submitting', '正在提交…') : t('composer.form_submit', '提交表单')}
            </button>
            {onCancel && (
              <button type="button" className="secondary-button" data-task-form-cancel
                disabled={submitState === 'submitting' || cancelling || Boolean(pending) || fieldBusy} onClick={() => void cancel()}>
                {cancelling ? t('composer.form_cancelling', '正在取消…') : t('common.cancel', '取消')}
              </button>
            )}
          </div>
        </>
      )}
      {pending && <button type="button" className="text-button" data-task-form-query
        disabled={submitState === 'submitting'} onClick={() => void query()}>{t('composer.continue_query', '查询原回执')}</button>}
      {sourceLabel && !inline && loadState !== 'unsupported' && (
        <details className="task-form-tech-details" data-task-form-source>
          <summary>{t('rendererNext.taskDetails', '查看详情')}</summary>
          <code>{sourceLabel}</code>
        </details>
      )}
      <div aria-live="polite">
        {submitState === 'accepted' && <p className="task-continuation-ok" role="status" data-task-form-result="accepted">{t('composer.form_accepted', '已接受，正在刷新任务和时间线。')}</p>}
        {submitState === 'unconfirmed' && <p className="task-continuation-error" role="alert" data-task-form-result="unconfirmed">
          {submitError || t('composer.continue_unconfirmed', '尚未收到接受回执；可查询原回执，不会重复创建任务。')}
        </p>}
        {submitState === 'unavailable' && <p className="task-continuation-error" role="alert" data-task-form-result="unavailable">{submitError}</p>}
        {submitState === 'error' && <p className="task-continuation-error" role="alert" data-task-form-result="error">{submitError}</p>}
      </div>
    </section>
  );
}

function acceptExtensions(accept: string | undefined): string[] {
  const out: string[] = [];
  const add = (value: string) => { if (value && !out.includes(value)) out.push(value); };
  const mimeExts: Record<string, string[]> = {
    'text/plain': ['txt'], 'text/markdown': ['md', 'markdown'], 'text/csv': ['csv'],
    'text/tab-separated-values': ['tsv'], 'application/json': ['json'], 'application/pdf': ['pdf'],
    'application/x-yaml': ['yaml', 'yml'], 'application/yaml': ['yaml', 'yml'],
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['docx'],
  };
  String(accept || '').split(',').map((value) => value.trim().toLowerCase()).forEach((part) => {
    if (!part) return;
    if (part.startsWith('.')) add(part.slice(1));
    else if (part === 'image/*') ['png', 'jpg', 'jpeg', 'webp', 'gif'].forEach(add);
    else if (part === 'video/*') ['mp4', 'webm', 'mov', 'm4v', 'ogv'].forEach(add);
    else if (mimeExts[part]) mimeExts[part].forEach(add);
    else if (part.includes('/')) {
      const tail = part.slice(part.indexOf('/') + 1);
      if (tail === 'jpeg') { add('jpg'); add('jpeg'); }
      else if (/^[a-z0-9.+-]+$/.test(tail)) add(tail.replace(/^x-/, ''));
    }
  });
  return out;
}

function FileInput({ field, value, setValue, disabled, beginFieldOperation, cid, taskId, t }: {
  field: TaskFormField;
  value: unknown;
  setValue: (value: unknown) => void;
  disabled: boolean;
  beginFieldOperation: BeginFieldOperation;
  cid: string;
  taskId: string;
  t: T;
}) {
  const [status, setStatus] = useState<'idle' | 'picking' | 'uploading' | 'error'>('idle');
  const [error, setError] = useState('');
  const selected = field.multiple
    ? (Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && !!item) : [])
    : (typeof value === 'string' && value ? [value] : []);
  const selectedRef = useRef<string[]>(selected);
  selectedRef.current = selected;
  const id = `task-form-${taskId}-${field.id}`;

  const pick = async () => {
    if (disabled) return;
    const operation = beginFieldOperation();
    if (!operation) return;
    const priorStatus = status;
    const priorError = error;
    setStatus('picking');
    try {
      const result = await pickTaskFiles(field.label || field.id, acceptExtensions(field.accept), field.multiple === true);
      if (!operation.isCurrent()) return;
      const files = result.files.slice(0, field.multiple ? undefined : 1);
      if (!files.length) {
        // Cancellation preserves both the current selection and any prior error.
        setStatus(priorStatus);
        setError(priorError);
        return;
      }
      setError('');
      setStatus('uploading');
      let next = field.multiple ? [...selectedRef.current] : [];
      for (const file of files) {
        if (!operation.isCurrent()) return;
        const uploaded = await uploadTaskAttachment(cid, file.name, file.dataBase64);
        if (!operation.isCurrent()) return;
        const name = uploaded.info.name;
        if (field.multiple) {
          if (!next.includes(name)) next.push(name);
        } else {
          next = [name];
        }
        selectedRef.current = next;
        setValue(field.multiple ? next : (next[0] || ''));
      }
      setStatus('idle');
    } catch (cause) {
      if (operation.isCurrent()) {
        setError(cause instanceof Error ? cause.message : String(cause));
        setStatus('error');
      }
    } finally {
      operation.end();
    }
  };

  const remove = (name: string) => {
    if (disabled) return;
    const next = selectedRef.current.filter((item) => item !== name);
    selectedRef.current = next;
    setValue(field.multiple ? next : '');
  };

  return (
    <div className="task-form-file" data-task-form-file={field.id}>
      <div className="task-form-file-actions">
        <button type="button" className="secondary-button" data-task-form-file-pick id={id}
          disabled={disabled} onClick={() => void pick()}>
          <Icon name="paperclip" />{t(field.multiple ? 'chat.form.file_pick_multi' : 'chat.form.file_pick', '选择文件')}
        </button>
        {status === 'picking' && <span className="task-form-file-state" data-task-form-file-status="picking" role="status">{t('chat.form.file_picking', '正在选择…')}</span>}
        {status === 'uploading' && <span className="task-form-file-state" data-task-form-file-status="uploading" role="status">{t('chat.form.file_uploading', '正在上传…')}</span>}
      </div>
      {selected.length > 0 && (
        <ul className="task-form-file-list">
          {selected.map((name) => (
            <li key={name} data-task-form-file-name={name}>
              <span title={name}>{name}</span>
              <button type="button" className="text-button" data-task-form-file-remove={name}
                disabled={disabled} onClick={() => remove(name)}>
                <Icon name="x" />{t('composer.remove_attachment', '移除')}
              </button>
            </li>
          ))}
        </ul>
      )}
      {status === 'error' && <p className="task-form-file-error" data-task-form-file-error role="alert">{error}</p>}
    </div>
  );
}

function DirectoryInput({ field, value, setValue, disabled, taskId, beginFieldOperation, t }: {
  field: TaskFormField;
  value: unknown;
  setValue: (value: unknown) => void;
  disabled: boolean;
  taskId: string;
  beginFieldOperation: BeginFieldOperation;
  t: T;
}) {
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState('');
  const id = `task-form-${taskId}-${field.id}`;
  const current = typeof value === 'string' ? value : '';
  const pick = async () => {
    if (disabled) return;
    const operation = beginFieldOperation();
    if (!operation) return;
    const priorError = error;
    setPicking(true);
    setError('');
    try {
      const result = await pickTaskDirectory(field.label || field.id);
      if (!operation.isCurrent()) return;
      if (result.cancelled) { setError(priorError); return; }
      if (result.path) setValue(result.path);
    } catch (cause) {
      if (operation.isCurrent()) setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (operation.isCurrent()) setPicking(false);
      operation.end();
    }
  };
  return (
    <div className="task-form-directory" data-task-form-directory={field.id}>
      <div className="task-form-file-actions">
        <button type="button" className="secondary-button" id={id} data-task-form-directory-pick
          disabled={disabled} onClick={() => void pick()}>
          <Icon name="folder" />{t(current ? 'input.dir.change' : 'input.dir.pick', current ? '更换目录' : '选择目录')}
        </button>
        {current && <span className="task-form-directory-value" data-task-form-directory-value title={current}>{current}</span>}
        {picking && <span className="task-form-file-state" data-task-form-directory-status="picking" role="status">{t('input.dir.picking', '正在选择目录…')}</span>}
      </div>
      {error && <p className="task-form-file-error" data-task-form-directory-error role="alert">{error}</p>}
    </div>
  );
}

function FormInput({ field, values, setValue, disabled, fieldBusy, beginFieldOperation, cid, taskId, t }: {
  field: TaskFormField;
  values: Record<string, unknown>;
  setValue: (fieldId: string, value: unknown) => void;
  disabled: boolean;
  fieldBusy: boolean;
  beginFieldOperation: BeginFieldOperation;
  cid: string;
  taskId: string;
  t: T;
}) {
  const id = `task-form-${taskId}-${field.id}`;
  const value = values[field.id];
  const set = (next: unknown) => setValue(field.id, next);
  if (field.type === 'textarea') {
    return <textarea id={id} data-task-form-input={field.id} value={String(value ?? '')} placeholder={field.placeholder}
      disabled={disabled} onChange={(event) => set(event.target.value)} rows={3} />;
  }
  if (field.type === 'boolean') {
    return (
      <span><Checkbox id={id} label={field.label || field.id} value={value === true}
        disabled={disabled} attrs={{ 'data-task-form-input': field.id }} onChange={set} /></span>
    );
  }
  if (field.type === 'select') {
    return <select id={id} data-task-form-input={field.id} value={String(value ?? '')} disabled={disabled}
      onChange={(event) => set(event.target.value)}>
      <option value=""></option>
      {(field.options || []).map((option) => <option key={option.value} value={option.value}>{option.label || option.value}</option>)}
    </select>;
  }
  if (field.type === 'multiselect') {
    const selected = Array.isArray(value) ? value.map(String) : [];
    return <select id={id} data-task-form-input={field.id} multiple value={selected} disabled={disabled}
      onChange={(event) => set(Array.from(event.target.selectedOptions, (option) => option.value))}>
      {(field.options || []).map((option) => <option key={option.value} value={option.value}>{option.label || option.value}</option>)}
    </select>;
  }
  if (field.type === 'file') {
    return <FileInput field={field} value={value} setValue={set} disabled={disabled || fieldBusy}
      beginFieldOperation={beginFieldOperation} cid={cid} taskId={taskId} t={t} />;
  }
  if (field.type === 'directory') {
    return <DirectoryInput field={field} value={value} setValue={set} disabled={disabled || fieldBusy}
      beginFieldOperation={beginFieldOperation} taskId={taskId} t={t} />;
  }
  return <input id={id} data-task-form-input={field.id} type={field.type === 'number' ? 'number' : 'text'}
    value={String(value ?? '')} placeholder={field.placeholder} min={field.min} max={field.max} disabled={disabled}
    onChange={(event) => set(field.type === 'number' ? (event.target.value === '' ? '' : Number(event.target.value)) : event.target.value)} />;
}

/** Group forms continue by the original message identity, without inventing
 * a personal assistant or changing the task that asked the question. */
export function GroupForm({ message, cid, t, onSubmit }: {
  message: TaskFormMessage; cid: string; t: T; onSubmit: (values: Record<string, unknown>) => Promise<void>;
}) {
  const form = message.form!;
  const [values, setValues] = useState<Record<string, unknown>>(() => form.values ??
    Object.fromEntries(form.fields.map(field => [field.id, initialValue(field)])));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  if (form.submitted && !form.continuation_pending && !error) return <p role="status">{t('chat.form.submitted_no_time')}</p>;
  if (form.fields.some(field => !SUPPORTED.has(field.type))) return <p role="alert">{t('composer.form_reason.confirmation_unavailable')}</p>;
  return <div className="task-form">
    {form.fields.map(field => <div key={field.id} className="task-form-field">
      <label htmlFor={`task-form-${message.id}-${field.id}`}>{field.label}</label>
      <FormInput field={field} values={values} setValue={(id, value) => setValues(old => ({ ...old, [id]: value }))}
        disabled={busy || form.submitted === true} fieldBusy={busy} cid={cid} taskId={message.id} t={t}
        beginFieldOperation={() => {
          if (busy) return null;
          setBusy(true);
          return { isCurrent: () => mounted.current, end: () => setBusy(false) };
        }} />
    </div>)}
    <SharedButton label={t('composer.form_submit')} attrs={{ 'data-group-form-submit': '' }} role="primary" loading={busy} disabled={Boolean(validValues(form.fields, values))}
      onClick={() => {
        setBusy(true);
        void onSubmit(values).then(() => setError('')).catch(err => setError(err.message)).finally(() => setBusy(false));
      }} />
    {error && <p role="alert">{error}</p>}
  </div>;
}

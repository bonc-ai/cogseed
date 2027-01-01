import { BotModelPicker, useBotModelCatalog, useBotVoice, type BotExecutionConfig } from './BotComposerTools';
import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { invokeContract, streamChannel } from '../api/bridge';
import type { SpaceItem } from '../api/spaces';
import type { useI18n } from '../i18n';
import { Icon } from './Icon';
import { Field, SharedButton } from './SharedFormControls';
import { BotAbilities, type AbilityArea } from './BotAbilities';
import { mainBotMembers } from '../api/agents';
import { Avatar, brandAvatar } from './Avatar';
import { BotMessageCognition } from './BotMessageCognition';
import type { CognitionDestination } from '../api/cognitionOntology';
import type { AgentSummary } from '../api/agents';
import { processActivity, thinkingLine } from './runActivity';
import {
  DelegationStatusCard,
  ForwardedBriefCard,
  MainBotFileCard,
  type DelegationCardModel,
} from './HandoffBrief';
import { GroupBoardDialog } from './GroupCollaboration';
import { accessSteerDraft, steerGroup } from '../api/groups';

const primaryContract = {
  channel: 'main_bot.primary',
  result: z.object({
    conversation: z.object({ conversation_id: z.string().min(1), space_id: z.string().nullish() }),
  }),
};

const createContract = {
  channel: 'main_bot.create',
  result: z.object({
    conversation: z.object({ conversation_id: z.string().min(1), space_id: z.string().nullish() }),
  }),
};

const delegationCardSchema = z.object({
  delegation_id: z.string(),
  target_id: z.string(),
  target_name: z.string().optional(),
  status: z.enum(['running', 'waiting', 'done', 'failed']),
  target_cid: z.string().optional(),
  target_message_id: z.string().optional(),
  note: z.string().optional(),
});

const forwardedFromSchema = z.object({
  actor_id: z.string(),
  actor_name: z.string().optional(),
  conversation_id: z.string(),
  message_id: z.string(),
  reason: z.string().optional(),
  files: z.array(z.string()).optional(),
});

const messageSchema = z.object({
  id: z.string().optional(),
  from: z.string(),
  text: z.string().nullish(),
  dispatch: z.boolean().optional(),
  failure_code: z.string().optional(),
  failure_kind: z.string().optional(),
  produced: z.array(z.string()).optional(),
  delegation_card: delegationCardSchema.optional(),
  delegation_result: z.object({ caller_id: z.string(), source_message_id: z.string() }).optional(),
  forwarded_from: forwardedFromSchema.optional(),
}).passthrough();

type MainBotMessage = z.output<typeof messageSchema>;

const groupMessage = z.object({ type: z.literal('message'), cid: z.string(), msg: messageSchema });
const processMessage = z.object({
  type: z.literal('process'),
  cid: z.string(),
  actor: z.string().optional(),
  turn_id: z.string().optional(),
  data: z.unknown(),
});
const groupEvent = z.union([groupMessage, processMessage]);
const streamMessage = z.object({ stream: z.literal('group'), data: groupEvent });
type ProcessMessage = z.output<typeof processMessage>;
const historyContract = { channel: 'conversations.history', result: z.object({ history: z.array(messageSchema) }) };

const sessionsContract = {
  channel: 'main_bot.list',
  result: z.object({
    sessions: z.array(z.object({
      cid: z.string(),
      title: z.string(),
      space: z.string(),
      primary: z.boolean().optional(),
      owner: z.string().optional(),
      directory: z.string().optional(),
      archived: z.boolean().optional(),
      group: z.boolean().optional(),
      purpose: z.string().optional(),
      source_cid: z.string().optional(),
      source_title: z.string().optional(),
      source_agent_id: z.string().optional(),
    })),
  }),
};
type Session = z.output<typeof sessionsContract.result>['sessions'][number];

const runtimeStatusContract = {
  channel: 'groupChat.runtimeStatus',
  result: z.object({
    steer_turn: z.object({ run_id: z.string(), turn_id: z.string(), actor: z.string().optional() }).optional(),
  }),
};

const followUpsContract = {
  channel: 'main_bot.followUps',
  result: z.object({ suggestions: z.array(z.string()) }),
};

const fileActionContract = {
  channel: 'workspace.openFile',
  result: z.object({ path: z.string() }).passthrough(),
};

const revealActionContract = {
  channel: 'workspace.revealPath',
  result: z.unknown(),
};

type TimelineEntry =
  | { kind: 'user'; key: string; row: MainBotMessage }
  | { kind: 'forwarded'; key: string; row: MainBotMessage }
  | { kind: 'delegation'; key: string; card: DelegationCardModel }
  | { kind: 'commander'; key: string; row: MainBotMessage }
  | { kind: 'assistant'; key: string; row: MainBotMessage };

function isFailedRow(row: MainBotMessage): boolean {
  return Boolean(row.failure_code || row.failure_kind || row.text?.trim().startsWith('⚠️'));
}

function fallbackSuggestions(rows: MainBotMessage[]): string[] {
  const lastCommander = [...rows].reverse().find(
    r => r.from === 'commander' && !r.dispatch && !r.delegation_card && Boolean(r.text?.trim()),
  );
  if (!lastCommander?.text?.trim() || isFailedRow(lastCommander)) return [];
  const lastUser = [...rows].reverse().find(r => r.from === 'user' && Boolean(r.text?.trim()));
  const text = `${lastUser?.text ?? ''}\n${lastCommander.text}`;
  const hasDoc = (lastCommander.produced?.length ?? 0) > 0 || /Word|\.docx|排版|字数/i.test(lastCommander.text);
  if (/作文|文章|记叙文|故事|写一篇/i.test(text)) {
    return hasDoc ? ['换个题目试试', '内容再具体点，写一件真事'] : ['排成 Word 文档发给我', '换个角度再写一版'];
  }
  if (/日报|周报|纪要|总结|汇报/i.test(text)) {
    return ['提炼成三点核心结论', '导出成正式文档'];
  }
  return hasDoc ? ['调整一下版式和篇幅', '再精简成摘要版'] : [];
}

export function MainBot({
  details, onDetails, manage,
  visible,
  t,
  spaces,
  generation,
  onBack,
  home,
  revision,
  actors,
  catalogLoaded,
  onOpenCognition,
  onOpenAssistant,
  target,
  draftSeed,
}: {
  details: boolean;
  onDetails: (open: boolean) => void;
  manage: (area: AbilityArea) => void;
  visible: boolean;
  t: ReturnType<typeof useI18n>['t'];
  spaces: SpaceItem[];
  generation: { current: number };
  onBack: () => void;
  home: number;
  revision: number;
  actors: ReadonlyMap<string, AgentSummary>;
  catalogLoaded: boolean;
  onOpenCognition: (destination: CognitionDestination) => void;
  onOpenAssistant?: (assistantId: string, targetCid?: string, targetMessageId?: string) => void;
  target?: string;
  draftSeed?: { text: string; version: number };
}) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [recipient, setRecipient] = useState('');
  const [quote, setQuote] = useState<MainBotMessage>();
  const [cid, setCid] = useState('');
  const [space, setSpace] = useState('');
  const [draft, setDraft] = useState('');
  const [model, setModel] = useState<BotExecutionConfig | null>(null);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [boardOpen, setBoardOpen] = useState(false);
  const [steerTurn, setSteerTurn] = useState<{ runId: string; turnId: string }>();
  const [steerBusy, setSteerBusy] = useState(false);
  const [steerNotice, setSteerNotice] = useState('');

  const [rows, setRows] = useState<MainBotMessage[]>([]);
  const [suggestions, setSuggestions] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [activity, setActivity] = useState<string>();
  const [processActive, setProcessActive] = useState(false);
  const thinkingRef = useRef('');
  const streamOwnsActivity = useRef(false);
  const end = useRef<HTMLDivElement>(null);
  const seq = useRef(0);
  const lock = useRef(false);
  const consumedSeed = useRef<number | undefined>(undefined);
  const restoredDraftId = useRef<string | undefined>(undefined);
  const draftRef = useRef('');
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useEffect(() => {
    if (draftSeed && consumedSeed.current !== draftSeed.version && visible && space) selectSpace('');
  }, [draftSeed, visible, space]);
  useEffect(() => {
    if (!draftSeed || consumedSeed.current === draftSeed.version || !visible || cid !== 'main-bot-000000000000' || space || busy) return;
    consumedSeed.current = draftSeed.version;
    void run(draftSeed.text, cid);
  }, [draftSeed, visible, cid, space, busy]);

  useEffect(() => () => { ++seq.current; }, []);
  useEffect(() => {
    if (visible) end.current?.scrollIntoView({ block: 'nearest' });
  }, [rows, visible, busy, suggestions]);
  useEffect(() => {
    setSteerTurn(undefined);
    setSteerNotice('');
    setBoardOpen(false);
    restoredDraftId.current = undefined;
  }, [cid]);
  // A group turn can outlive one send stream (or a renderer reload). Poll the
  // host runtime status so the composer can bind a supplement to the exact
  // live run + turn, and recover any durable unconfirmed supplement draft.
  useEffect(() => {
    if (!visible || !cid || !sessions.some(row => row.cid === cid && row.group)) {
      setSteerTurn(undefined);
      return;
    }
    let live = true;
    const poll = async () => {
      try {
        const status = await invokeContract(runtimeStatusContract, { cid });
        if (!live) return;
        const current = status.steer_turn;
        setSteerTurn(current ? { runId: current.run_id, turnId: current.turn_id } : undefined);
        const drafts = await accessSteerDraft(cid);
        if (!live) return;
        const draft = drafts.draft;
        if (draft && restoredDraftId.current !== draft.requestId && !draftRef.current.trim()) {
          restoredDraftId.current = draft.requestId;
          setDraft(draft.content);
          setSteerNotice(draft.uncertain
            ? t('groups.steerUncertain', 'Your draft is still here. Check whether the original task received it before sending again.')
            : t('groups.steerMissed', 'Instruction not received. Your draft is ready to send separately.'));
        } else if (!draft && restoredDraftId.current && !draftRef.current.trim()) {
          restoredDraftId.current = undefined;
        }
      } catch {
        if (live) setSteerTurn(undefined);
      }
    };
    void poll();
    const timer = window.setInterval(() => { void poll(); }, 2000);
    return () => { live = false; window.clearInterval(timer); };
  }, [visible, cid, sessions, t]);

  function filterRelevantHistory(list: MainBotMessage[]): MainBotMessage[] {
    return list.filter(
      row => !row.dispatch && Boolean(row.text?.trim() || row.delegation_card || row.delegation_result || row.produced?.length),
    );
  }

  async function loadHistory(targetCid: string, isCurrent: () => boolean) {
    const result = await invokeContract(historyContract, { cid: targetCid, limit: 500 });
    if (!isCurrent()) return;
    const filtered = filterRelevantHistory(result.history);
    setRows(filtered);
    void invokeContract(followUpsContract, { cid: targetCid })
      .then(({ suggestions: list }) => {
        if (isCurrent()) setSuggestions(list.length ? list : fallbackSuggestions(filtered));
      })
      .catch(() => {
        if (isCurrent()) setSuggestions(fallbackSuggestions(filtered));
      });
  }

  // Ensure and open the workspace's persistent primary Main BOT conversation on entry.
  useEffect(() => {
    if (!visible) return;
    let active = true;
    const account = generation.current;
    const isCurrent = () => active && account === generation.current;


    void (async () => {
      try {
        const listed = await invokeContract(sessionsContract, {}).catch(() => ({ sessions: [] as Session[] }));
        if (!isCurrent()) return;
        let nextSessions = listed.sessions;

        const desiredCid = target;
        if (desiredCid) {
          if (!nextSessions.some(row => row.cid === desiredCid && !row.archived)) throw new Error('Conversation unavailable');
          setSessions(current => [...nextSessions, ...current.filter(item => !nextSessions.some(row => row.cid === item.cid))]);

          if (cid !== desiredCid || !lock.current) {
            setCid(desiredCid);
            const matchedSpace = nextSessions.find(item => item.cid === desiredCid)?.space;
            if (matchedSpace !== undefined) setSpace(matchedSpace);
            await loadHistory(desiredCid, isCurrent);
          }
          return;
        }

        // Open the persistent primary conversation for the selected space automatically.
        try {
          const { conversation } = await invokeContract(primaryContract, { spaceId: space });
          if (!isCurrent()) return;
          const primaryCid = conversation.conversation_id;
          if (!nextSessions.some(item => item.cid === primaryCid)) {
            nextSessions = [{ cid: primaryCid, title: 'CogSeed', space, primary: true }, ...nextSessions];
          }
          setSessions(nextSessions);

          if (!cid || !nextSessions.some(item => item.cid === cid && item.space === space)
            || (draftSeed && consumedSeed.current !== draftSeed.version)) {
            setCid(primaryCid);
            await loadHistory(primaryCid, isCurrent);
          }
        } catch {
          // Fallback for minimal test harnesses without `main_bot.primary`.
          setSessions(nextSessions);

          const firstForSpace = nextSessions.find(item => !item.group && item.space === space);
          if (!cid && firstForSpace) {
            setCid(firstForSpace.cid);
            await loadHistory(firstForSpace.cid, isCurrent);
          }
        }
      } catch {
        if (isCurrent()) setError(t('rendererNext.session.failed'));
      }
    })();

    return () => { active = false; };
  }, [visible, generation, target, space, draftSeed]);

  useEffect(() => {
    if (!visible || !cid) return;
    const account = generation.current;
    const subscription = streamChannel<unknown>('groupChat.events', { cid }, event => {
      if (account !== generation.current) return;
      const parsedMessage = groupMessage.safeParse(event);
      if (parsedMessage.success && parsedMessage.data.cid === cid) {
        appendMessage(parsedMessage.data.msg);
        return;
      }
      if (streamOwnsActivity.current) return;
      const parsedProcess = processMessage.safeParse(event);
      if (parsedProcess.success && parsedProcess.data.cid === cid) observeProcess(parsedProcess.data, cid);
    });
    void subscription.promise.catch(() => undefined);
    return () => subscription.cancel();
  }, [visible, cid, generation]);

  function observeProcess(ev: ProcessMessage, targetCid: string) {
    if (ev.cid !== targetCid) return;
    if (ev.actor && ev.actor !== 'commander' && !currentGroup) return;
    const update = processActivity(ev.data, t);
    if (!update) return;
    if (update.kind === 'thinking') {
      setProcessActive(true);
      thinkingRef.current = (thinkingRef.current + update.chunk).slice(-4000);
      const line = thinkingLine(thinkingRef.current);
      if (line) setActivity(line);
    } else if (update.kind === 'status') {
      setProcessActive(true);
      setActivity(update.label);
    } else if (update.kind === 'tool') {
      thinkingRef.current = '';
      if (update.phase === 'start') {
        setProcessActive(true);
        setActivity(update.label);
      } else {
        setActivity(undefined);
      }
    } else if (update.kind === 'text') {
      thinkingRef.current = '';
      setActivity(undefined);
    }
  }

  function appendMessage(row: MainBotMessage) {
    if (row.dispatch || !row.id) return;
    if (!row.text?.trim() && !row.delegation_card && !row.delegation_result && !row.produced?.length) return;
    if (row.from === 'commander' && row.text?.trim()) {
      thinkingRef.current = '';
      setActivity(undefined);
      setProcessActive(false);
    }
    setRows(previous => {
      const idx = previous.findIndex(item => item.id === row.id);
      if (idx >= 0) {
        const copy = previous.slice();
        copy[idx] = row;
        return copy;
      }
      return [...previous, row];
    });
  }

  async function submitSupplement() {
    const content = draft.trim();
    if (!steerTurn || !content || steerBusy) return;
    setSteerBusy(true);
    setSteerNotice('');
    try {
      const result = await steerGroup(cid, steerTurn.runId, steerTurn.turnId, crypto.randomUUID(), content);
      if (result.consumed) {
        restoredDraftId.current = undefined;
        setSteerNotice(t('groups.steerDone', 'Instruction added to the current turn.'));
        setDraft(current => current === draft ? '' : current);
      } else if (result.uncertain) {
        setSteerNotice(t('groups.steerUncertain', 'Your draft is still here. Check whether the original task received it before sending again.'));
      } else {
        setSteerNotice(t('groups.steerMissed', 'Instruction not received. Your draft is ready to send separately.'));
      }
    } catch {
      setSteerNotice(t('groups.steerReadFailed', 'Couldn’t sync the draft. Reopen this conversation to check it.'));
    } finally {
      setSteerBusy(false);
    }
  }

  async function run(content: string, currentCid: string) {
    if (lock.current || (target && (!currentCid || currentCid !== target))) return;
    lock.current = true;
    const token = ++seq.current;
    const account = generation.current;
    const current = () => token === seq.current && account === generation.current;
    setBusy(true);
    setError('');
    setActivity(undefined);
    setProcessActive(false);
    thinkingRef.current = '';
    if (content) setSuggestions([]);
    try {
      let id = currentCid;
      if (!id) {
        try {
          const { conversation } = await invokeContract(primaryContract, { spaceId: space });
          if (!current()) return;
          id = conversation.conversation_id;
        } catch {
          const { conversation } = await invokeContract(createContract, { title: content.slice(0, 40) || 'CogSeed', spaceId: space });
          if (!current()) return;
          if ((conversation.space_id || '') !== space) throw new Error(t('rendererNext.workspaces.unavailable'));
          id = conversation.conversation_id;
        }
        setCid(id);
        setSessions(old => old.some(s => s.cid === id) ? old : [{ cid: id, title: content.slice(0, 40) || 'CogSeed', space }, ...old]);
      }
      if (content) {
        let failure = '';
        // Move the sent text out of the composer as soon as the stream starts
        // so a supplement can be typed for the same running turn. Anything
        // typed afterward is a new draft and must never be overwritten by the
        // finishing original send.
        setDraft(current => current === content ? '' : current);
        streamOwnsActivity.current = true;
        try {
          await streamChannel<{ type: string; text?: string; event?: unknown }>('conversations.sendStream', {
            cid: id,
            content: quote ? '「' + (quote.from === 'commander' ? 'CogSeed' : actors.get(quote.from)?.name || quote.from) + '」' + quote.text?.slice(0, 500) + '\n\n' + content : content,
            recipient_agent_id: recipient || currentGroup?.owner || 'commander',
            ...(model ? { execution_config: model } : {}),
            ...(attachments.length ? { attachments } : {}),
            recipient_origin: 'user_selection',
            submit_request_id: 'req-' + crypto.randomUUID(),
          }, event => {
            if (!current()) return;
            if (event.type === 'error') failure = event.text || t('rendererNext.session.failed');
            const parsed = streamMessage.safeParse(event.event);
            if (!parsed.success || parsed.data.data.cid !== id) return;
            if (parsed.data.data.type === 'message') appendMessage(parsed.data.data.msg);
            else observeProcess(parsed.data.data, id);
          }).promise;
        } finally {
          streamOwnsActivity.current = false;
        }
        if (!current()) return;
        if (failure) setError(failure);
        else {
          setAttachments([]);
          // Preserve text typed while the turn was running (a pending
          // supplement draft); only the message that was actually sent is cleared.
          setDraft(current => current === content ? '' : current);
          setRecipient('');
          setQuote(undefined);
          if (restoredDraftId.current) {
            const id = restoredDraftId.current;
            restoredDraftId.current = undefined;
            void accessSteerDraft(cid, id).catch(() => undefined);
          }
        }
      }
      await loadHistory(id, current);
    } catch (err) {
      if (current()) setError(err instanceof Error ? err.message : String(err));
    } finally {
      lock.current = false;
      if (current()) {
        setBusy(false);
        setActivity(undefined);
        setProcessActive(false);
        thinkingRef.current = '';
      }
    }
  }

  function selectSession(id: string) {
    setCid(id);
    const found = sessions.find(item => item.cid === id);
    if (found) setSpace(found.space || '');
    setRows([]);
    setSuggestions([]);
    setError('');
    setActivity(undefined);
    setProcessActive(false);
    thinkingRef.current = '';
    if (id) void run('', id);
  }

  function selectSpace(nextSpace: string) {
    if (nextSpace === space) return;
    setSpace(nextSpace);
    setCid('');
    setRows([]);
    setSuggestions([]);
    setError('');
    setActivity(undefined);
    setProcessActive(false);
    thinkingRef.current = '';
  }

  // Only an explicit sidebar click leaves a project. Never move an in-flight turn or draft.
  const lastHome = useRef(home);
  useEffect(() => {
    if (lastHome.current === home) return;
    lastHome.current = home;
    if (space && !target && !lock.current && !draft) selectSpace('');
  }, [home, space, target, draft]);

  const lastRevision = useRef(revision);
  useEffect(() => {
    if (revision === lastRevision.current) return;
    lastRevision.current = revision;
    if (!lock.current && !draft && visible) {
      void invokeContract(createContract, { title: t('rendererNext.session.new'), spaceId: space })
        .then(({ conversation }) => {
          const nextId = conversation.conversation_id;
          setSessions(old => [{ cid: nextId, title: t('rendererNext.session.new'), space }, ...old]);
          setCid(nextId);
          setRows([]);
          setSuggestions([]);
        })
        .catch(() => selectSession(''));
    }
  }, [revision]);

  const timelineEntries = useMemo<TimelineEntry[]>(() => {
    const entries: TimelineEntry[] = [];
    const delegationIndex = new Map<string, number>();
    const hasExplicitDelegationForActor = new Set<string>();

    for (const row of rows) {
      if (row.delegation_card) {
        hasExplicitDelegationForActor.add(row.delegation_card.target_id);
      }
    }

    for (let i = 0; i < rows.length; i++) {
      const row = rows[i];
      const key = row.id ?? `idx-${i}`;

      if (row.delegation_card) {
        const dc = row.delegation_card;
        const actor = actors.get(dc.target_id);
        const card: DelegationCardModel = {
          delegationId: dc.delegation_id,
          targetId: dc.target_id,
          targetName: actor?.name || dc.target_name || dc.target_id,
          status: dc.status,
          targetCid: dc.target_cid,
          targetMessageId: dc.target_message_id,
          note: dc.note,
        };
        const existingPos = delegationIndex.get(dc.delegation_id);
        if (existingPos !== undefined) {
          entries[existingPos] = { kind: 'delegation', key: entries[existingPos].key, card };
        } else {
          delegationIndex.set(dc.delegation_id, entries.length);
          entries.push({ kind: 'delegation', key: `dg-${dc.delegation_id}`, card });
        }
        continue;
      }

      // A group exposes each member's delivered message in its own timeline.
      // Private specialist drafts remain in the specialist's conversation.
      if (sessions.some(session => session.cid === cid && session.group)
        && row.from !== 'user' && row.from !== 'commander'
        && (row.delegation_result || (Array.isArray(row.to) && row.to.includes('user')))
        && (row.text?.trim() || row.produced?.length)) {
        entries.push({ kind: 'assistant', key, row });
        continue;
      }

      // Suppress nested specialist draft spam in the main BOT conversation.
      if (row.delegation_result || (row.from !== 'user' && row.from !== 'commander')) {
        if (row.delegation_result?.caller_id === 'commander' && !hasExplicitDelegationForActor.has(row.from)) {
          const actor = actors.get(row.from);
          const syntheticId = `legacy-${row.id ?? i}`;
          entries.push({
            kind: 'delegation',
            key: syntheticId,
            card: {
              delegationId: syntheticId,
              targetId: row.from,
              targetName: actor?.name || row.from,
              status: 'done',
            },
          });
        }
        continue;
      }

      if (row.from === 'user') {
        if (row.forwarded_from) {
          entries.push({ kind: 'forwarded', key, row });
        } else if (row.text?.trim()) {
          entries.push({ kind: 'user', key, row });
        }
        continue;
      }

      if (row.from === 'commander' && (row.text?.trim() || row.produced?.length)) {
        entries.push({ kind: 'commander', key, row });
      }
    }

    return entries;
  }, [rows, actors, sessions, cid]);

  const hasRunningDelegation = timelineEntries.some(
    entry => entry.kind === 'delegation' && entry.card.status === 'running',
  );
  const lastEntry = timelineEntries.at(-1);
  const showFollowUps = !busy
    && lastEntry?.kind === 'commander'
    && !isFailedRow(lastEntry.row)
    && suggestions.length > 0;

  async function openProducedFile(filePath: string) {
    try {
      await invokeContract(fileActionContract, { cid, path: filePath });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  async function revealProducedFile(filePath: string) {
    try {
      await invokeContract(revealActionContract, { cid, path: filePath });
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  const [members, setMembers] = useState<string[] | null>();
  useEffect(() => {
    let current = true;
    setMembers(undefined);
    if (cid) void mainBotMembers(cid).then(ids => {
      if (current) setMembers(ids);
    }, () => { if (current) setMembers(null); });
    return () => { current = false; };
  }, [cid, details, target]);
  const currentGroup = sessions.find(row => row.cid === cid && row.group);
  const modelRecipient = actors.get(recipient || currentGroup?.owner || 'commander') ?? { agent_id: 'commander' };
  const modelCatalog = useBotModelCatalog(modelRecipient, generation, visible);
  const voice = useBotVoice({ t, scopeKey: JSON.stringify([generation.current, cid]),
    disabled: busy || !visible, onText: text => setDraft(value => value + text) });
  useEffect(() => { setAttachments([]); setRecipient(''); setModel(null); }, [cid]);
  const attachmentScope = useRef(cid);
  attachmentScope.current = cid;
  const historySessions = sessions.filter(s => !s.group && !s.space);
  const canSteer = Boolean(currentGroup && steerTurn);

  return (
    <section hidden={!visible} className="thread-view main-bot" aria-label={t('mainBot.title')}>
      <header className="thread-header main-bot-header">
        <div className="main-bot-header-identity">
          <SharedButton
            className="thread-directory-back"
            icon="chevron-left"
            role="ghost"
            label={t('rendererNext.assistants')}
            onClick={onBack}
          />
        </div>
        <button type="button" className="bot-main-pill" aria-controls="bot-header-options" aria-expanded={details} onClick={() => onDetails(!details)}>
          <img className="main-bot-header-avatar" src={brandAvatar} alt="" />
          {currentGroup?.title || t('mainBot.title')}<span aria-hidden="true">›</span>
        </button>
        {currentGroup && <div className="thread-panel-actions main-bot-group-tools">
          <SharedButton role="ghost" icon="layout-grid" label={t('groups.board', 'Shared board')}
            attrs={{ 'data-group-board': '' }} onClick={() => setBoardOpen(true)} />
        </div>}
      </header>
      <div className="thread-columns main-columns" data-thread-panel-open={details}>
        {details && <aside className="thread-inspector main-inspector" id="bot-header-options"
          aria-label={t('rendererNext.detail.tabsLabel')} onKeyDown={e => { if (e.key === 'Escape') onDetails(false); }}>
          <header className="thread-inspector-header"><h3>{currentGroup ? '群详情' : t('rendererNext.detail.tabsLabel')}</h3>
            <SharedButton iconOnly icon="x" role="ghost" label={t('common.close')} onClick={() => onDetails(false)} />
          </header>
          <div className="ability-profile"><img src={brandAvatar} alt="" width="38" height="38" />
            <strong>{currentGroup?.title || t('mainBot.title')} · {currentGroup ? t('home.newGroup', '群组') : t('mainBot.subtitle')}</strong></div>
          {currentGroup?.purpose && <p className="bot-detail-tab-description">{currentGroup.purpose}</p>}
          {currentGroup?.source_cid && <div className="main-bot-group-source">
            <p className="bot-detail-tab-description">
              {t('groups.sourceChat', '来源私聊')}：{currentGroup.source_title || currentGroup.source_cid}
            </p>
            <SharedButton size="sm" role="ghost" icon="message-square" label={t('groups.openSource', '查看来源私聊')}
              attrs={{ 'data-group-source': '' }}
              onClick={() => currentGroup.source_agent_id && onOpenAssistant?.(currentGroup.source_agent_id, currentGroup.source_cid)} />
          </div>}
          <p className="bot-detail-tab-description">{currentGroup
            ? '群主 · ' + (currentGroup.owner && currentGroup.owner !== 'commander' ? actors.get(currentGroup.owner)?.name || currentGroup.owner : 'CogSeed')
            : t('botAbilities.mainRole')}</p>
          {currentGroup?.directory && <p className="bot-detail-tab-description">{currentGroup.directory}</p>}
          {!currentGroup && historySessions.length > 1 && <div className="main-bot-header-controls">
            <Field kind="select" id="main-bot-history" ariaLabel={t('personal_bot.directory_history')}
              disabled={busy || !!draft} value={cid} onChange={selectSession}
              options={historySessions.map(s => ({
                value: s.cid, label: s.primary ? t('mainBot.title') : s.title,
              }))} />
          </div>}
          <details className="bot-roster" open>
            <summary>{t('botAbilities.roster')} {members?.length ?? ''}</summary>
            {members === null ? <p>{t('botAbilities.failed')}</p> : members === undefined ? <p>{t('common.loading')}</p>
              : members.map(id => <button type="button" key={id} className="ability-profile" title={id}
                  onClick={() => onOpenAssistant?.(id)}>
                  <Avatar identity={actors.get(id) ?? { agent_id: id }} size={28} catalogLoaded={catalogLoaded} />
                  <span>{actors.get(id)?.name || id}</span>
                </button>)}
          </details>
          {!currentGroup && <details><summary>{t('botAbilities.library')}</summary>
            <p className="bot-detail-tab-description">{t('botAbilities.globalHint')}</p>
            <BotAbilities t={t} manage={manage} />
          </details>}
        </aside>}
      </div>
      <div className="main-bot-body">
        <div className="main-bot-log" role="log">
          {!timelineEntries.length && !busy && (
            <div className="main-bot-empty">
              <img className="main-bot-empty-avatar" src={brandAvatar} alt="" />
              <h3>{currentGroup?.title || t('mainBot.title')}</h3>
              <p>{currentGroup ? currentGroup.purpose || '直接发消息给群主，或选择要回应的成员。' : t('mainBot.intro')}</p>
            </div>
          )}

          {timelineEntries.map(entry => {
            if (entry.kind === 'user') {
              return (
                <div key={entry.key} className="hob-msg-row is-user">
                  <div className="hob-user-bubble">{currentGroup && Array.isArray(entry.row.to) && entry.row.to.filter((id): id is string => typeof id === 'string' && id !== 'user').map(id =>
                    <strong key={id}>@{id === 'commander' ? 'CogSeed' : actors.get(id)?.name || id} </strong>)}{entry.row.text}</div>
                </div>
              );
            }

            if (entry.kind === 'forwarded') {
              const fw = entry.row.forwarded_from!;
              const actor = actors.get(fw.actor_id);
              const senderName = actor?.name || fw.actor_name || fw.actor_id;
              return (
                <div key={entry.key} className="hob-msg-row is-user">
                  <ForwardedBriefCard
                    senderId={fw.actor_id}
                    senderName={senderName}
                    senderActor={actor}
                    text={entry.row.text ?? ''}
                    files={fw.files}
                    catalogLoaded={catalogLoaded}
                    t={t}
                    collapsible
                    onJump={onOpenAssistant
                      ? () => onOpenAssistant(fw.actor_id, fw.conversation_id, fw.message_id)
                      : undefined}
                  />
                </div>
              );
            }

            if (entry.kind === 'delegation') {
              const actor = actors.get(entry.card.targetId);
              return (
                <div key={entry.key} className="hob-msg-row is-delegation">
                  <DelegationStatusCard
                    card={entry.card}
                    actor={actor}
                    catalogLoaded={catalogLoaded}
                    t={t}
                    onOpen={!currentGroup && onOpenAssistant
                      ? () => onOpenAssistant(entry.card.targetId, entry.card.targetCid, entry.card.targetMessageId)
                      : undefined}
                  />
                </div>
              );
            }

            const speaker = entry.row.from;
            const identity = actors.get(speaker);
            const producedFiles = entry.row.produced ?? [];
            return (
              <div key={entry.key} className="hob-msg-row is-commander">
                {currentGroup && <div className="group-speaker-label">
                  {speaker === 'commander' ? <img src={brandAvatar} width="24" height="24" alt="" />
                    : <Avatar identity={identity ?? { agent_id: speaker }} size={24} catalogLoaded={catalogLoaded} />}
                  <strong>{speaker === 'commander' ? t('mainBot.title') : identity?.name || speaker}</strong>
                  {entry.row.text && !isFailedRow(entry.row) && <button type="button" disabled={busy} onClick={() => {
                    setRecipient(speaker); setQuote(entry.row); document.getElementById('main-bot-input')?.focus();
                  }}>引用回复</button>}
                </div>}
                {producedFiles.length > 0 && (
                  <div className="hob-file-list">
                    {producedFiles.map(filePath => (
                      <MainBotFileCard
                        key={filePath}
                        filePath={filePath}
                        t={t}
                        onOpen={() => void openProducedFile(filePath)}
                        onReveal={() => void revealProducedFile(filePath)}
                      />
                    ))}
                  </div>
                )}
                {entry.row.text?.trim() && (
                  <article className="thread-message hob-commander-bubble" data-message-role="assistant">
                    <BotMessageCognition
                      message={entry.row}
                      text={entry.row.text}
                      conversationId={cid}
                      t={t}
                      account={generation}
                      onOpen={onOpenCognition}
                      readOnly={false}
                    />
                  </article>
                )}
              </div>
            );
          })}

          {showFollowUps && (
            <div className="hob-followup-row" aria-label="快捷追问">
              {suggestions.map(chip => (
                <button
                  key={chip}
                  type="button"
                  className="hob-followup-chip"
                  onClick={() => void run(chip, cid)}
                >
                  {chip}
                </button>
              ))}
            </div>
          )}

          {(busy || processActive) && !hasRunningDelegation && (
            <div className="hob-activity-line" role="status">
              <img className="hob-activity-avatar" src={brandAvatar} alt="" />
              <span className="hob-activity-text hob-activity-shimmer">{activity || t('mainBot.thinking', '正在思考并拆解任务…')}</span>
            </div>
          )}
          <div ref={end} />
        </div>

        {error && (
          <div className="hob-error-bar" role="alert">
            <span>{error}</span>
            {cid && <SharedButton role="ghost" label={t('rendererNext.retry')} onClick={() => void run('', cid)} />}
          </div>
        )}

        {visible && <form
          className="composer-card main-bot-composer"
          onSubmit={e => {
            e.preventDefault();
            if (busy && canSteer && draft.trim() && !steerBusy) {
              void submitSupplement();
              return;
            }
            if (!busy && !voice.active && !voice.busy && draft.trim() && modelCatalog.status === 'ready'
              && !modelCatalog.isPending() && (!target || cid)) void run(draft.trim(), cid);
          }}
          onKeyDown={e => {
            if (
              e.target instanceof HTMLTextAreaElement
              && e.key === 'Enter'
              && !e.shiftKey
              && !e.nativeEvent.isComposing
              && e.keyCode !== 229
            ) {
              e.preventDefault();
              e.currentTarget.requestSubmit();
            }
          }}
        >
          <Field
            id="main-bot-input"
            kind="textarea"
            value={draft}
            disabled={busy && !canSteer}
            onChange={setDraft}
            readOnly={voice.active || voice.busy}
            ariaLabel={t('mainBot.inputPlaceholder', '给 CogSeed 发消息…')}
            placeholder={voice.active ? voice.partial || t('chat.stt.stop_hint') : currentGroup ? t('home.groupInput', '给群组发消息…') : t('mainBot.inputPlaceholder', '给 CogSeed 发消息…')}
          />
          {attachments.length > 0 && <div className="composer-refs">{attachments.map(name =>
            <SharedButton key={name} label={name} icon="x" role="ghost" disabled={busy}
              onClick={() => setAttachments(items => items.filter(item => item !== name))} />)}</div>}
          {voice.feedback && <p role="status">{voice.feedback}</p>}
          <footer className="composer-tool-row">
            <div className="composer-tool-group">
              <button type="button" className="composer-tool-button" aria-label={t('composer.add_attachment', '添加附件')}
                disabled={busy || !cid} onClick={() => {
                  const account = generation.current;
                  const sourceCid = cid;
                  void invokeContract({ channel: 'conversations.attachments.pickAndUpload',
                    result: z.object({ items: z.array(z.object({ info: z.object({ name: z.string() }) })),
                      failed: z.array(z.object({ name: z.string(), error: z.string() })) }) }, { cid }).then(result => {
                    if (account !== generation.current || sourceCid !== attachmentScope.current) return;
                    setAttachments(items => [...new Set([...items, ...result.items.map(item => item.info.name)])]);
                    if (result.failed.length) setError(result.failed.map(item => item.name + ' ' + item.error).join('，'));
                  }).catch(error => setError(String(error)));
                }}><Icon name="plus" /></button>
              <label className="composer-chip composer-recipient main-recipient-chip">
                <span className="composer-mention-mark">@</span>
                <span className="composer-chip-name">{actors.get(recipient || currentGroup?.owner || 'commander')?.name || 'CogSeed'}</span>
                <Icon name="chevron-down" />
                <select aria-label={t('botAbilities.roster')} disabled={busy} value={recipient}
                  onChange={event => { setRecipient(event.target.value); setModel(null); }}>
                  <option value="">@ {currentGroup?.owner && currentGroup.owner !== 'commander'
                    ? actors.get(currentGroup.owner)?.name || currentGroup.owner : 'CogSeed'}</option>
                  {currentGroup && <option value="commander">@ CogSeed</option>}
                  {members?.map(id => <option key={id} value={id}>@ {actors.get(id)?.name || id}</option>)}
                </select>
              </label>
              <span className="composer-divider" aria-hidden="true" />
              {!currentGroup && <label className="composer-chip composer-space-chip">
                <Icon name="layout-grid" />
                <span className="composer-space-name">{spaces.find(item => item.space_id === space)?.name || t('mainBot.generalChat', '普通对话')}</span>
                <Icon name="chevron-down" />
                <select aria-label={t('rendererNext.detail.spaceScope', '对话范围')} value={space} disabled={busy}
                  onChange={event => { setAttachments([]); selectSpace(event.target.value); }}>
                  <option value="">{t('mainBot.generalChat', '普通对话')}</option>
                  {spaces.map(item => <option key={item.space_id} value={item.space_id}>{item.name}</option>)}
                </select>
              </label>}
            </div>
            <div className="composer-tool-group">
              {canSteer && <SharedButton role="ghost" size="sm"
                label={steerBusy ? t('groups.steerPending', '等待助手接收补充指令…') : t('groups.steer', 'Add to current turn')}
                loading={steerBusy} disabled={steerBusy || !draft.trim()}
                attrs={{ 'data-group-steer': '' }} onClick={() => void submitSupplement()} />}
              <BotModelPicker t={t} recipient={modelRecipient} catalog={modelCatalog} disabled={busy}
                value={model} onChange={setModel} />
              {(voice.active || voice.busy) && <SharedButton role="ghost" size="sm"
                label={t('chat.stt.cancel')} onClick={voice.cancel} />}
              <button type="button" className="composer-tool-button" data-composer-voice aria-pressed={voice.active}
                disabled={busy || voice.busy} aria-label={t('composer.voice', '语音输入')} onClick={voice.toggle}>
                <Icon name={voice.busy ? 'loader' : 'mic'} />
              </button>
            <button
              type="submit"
              className="composer-tool-button"
              data-composer-send
              disabled={busy || voice.active || voice.busy || !draft.trim() || modelCatalog.status !== 'ready' || (!!target && !cid)}
              aria-label={t('mainBot.send')}
              title={t('mainBot.send')}
            >
              <Icon name="arrow-up" />
            </button>
            </div>
          </footer>
          {steerNotice && <p className="composer-status" role="status" data-group-steer-status>{steerNotice}</p>}
        </form>}
        {boardOpen && currentGroup && cid && <GroupBoardDialog cid={cid} t={t} onClose={() => setBoardOpen(false)} />}
      </div>
    </section>
  );
}

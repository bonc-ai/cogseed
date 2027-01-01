import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { accessSteerDraft, steerGroup } from '../api/groups';

export type SteerDraftView = { requestId: string; content: string; uncertain: boolean };

// The normal submit path is deliberately separate. Only the explicit action
// below can append plain text to a particular running collaborator's turn.
export function usePersonalSupplement(cid: string | undefined, assistantId: string, spaceId: string | null,
  account: { current: number }, content: string, setContent: Dispatch<SetStateAction<string>>) {
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [drafts, setDrafts] = useState<SteerDraftView[]>([]);
  const [activeDraftId, setActiveDraftId] = useState<string>();
  const generation = account.current;
  const revision = useRef(0);
  const request = useRef<{ key: string; id: string } | undefined>(undefined);
  const draftId = useRef<string | undefined>(undefined);
  const edited = useRef(0);
  const latest = useRef(content);
  const inFlight = useRef(false);
  useLayoutEffect(() => {
    if (latest.current !== content) edited.current++;
    latest.current = content;
  }, [content]);
  useLayoutEffect(() => {
    const scope = ++revision.current;
    const version = edited.current;
    request.current = undefined;
    draftId.current = undefined;
    inFlight.current = false;
    setBusy(false);
    setStatus('');
    setDrafts([]);
    setActiveDraftId(undefined);
    if (!cid) return;
    const current = () => revision.current === scope && generation === account.current && version === edited.current;
    void accessSteerDraft(cid, undefined, { assistantId, spaceId }).then(({ draft, drafts: recovered }) => {
      if (!current()) return;
      const list = recovered?.length ? recovered : draft ? [draft] : [];
      if (!list.length) return;
      const shown = latest.current ? list.find(item => item.content === latest.current) : list[0];
      if (!shown) return;
      setDrafts(list);
      draftId.current = shown.requestId;
      setActiveDraftId(shown.requestId);
      if (latest.current !== shown.content) setContent(shown.content);
      setStatus(shown.uncertain ? 'groups.steerUncertain' : 'groups.steerMissed');
    }).catch(() => { if (current()) setStatus('groups.steerReadFailed'); });
    return () => { revision.current++; inFlight.current = false; };
  }, [cid, assistantId, spaceId, account, generation, setContent]);

  function choose(requestId: string) {
    const item = drafts.find(draft => draft.requestId === requestId);
    if (!item || busy || inFlight.current) return;
    edited.current++;
    draftId.current = item.requestId;
    setActiveDraftId(item.requestId);
    setContent(item.content);
    setStatus(item.uncertain ? 'groups.steerUncertain' : 'groups.steerMissed');
  }

  function dismiss() {
    const id = draftId.current;
    const scope = revision.current;
    edited.current++;
    draftId.current = undefined;
    setActiveDraftId(undefined);
    setDrafts(list => list.filter(item => item.requestId !== id));
    request.current = undefined;
    setStatus('');
    if (id && cid && account.current === generation) {
      void accessSteerDraft(cid, id, { assistantId, spaceId }).catch(() => {
        if (scope === revision.current && generation === account.current) setStatus('groups.steerReadFailed');
      });
    }
  }

  async function send(turn: { runId: string; id: string }) {
    if (!cid || generation !== account.current || inFlight.current || busy || !content.trim()) return;
    inFlight.current = true;
    const scope = revision.current;
    const current = () => revision.current === scope && generation === account.current;
    const text = content;
    const key = JSON.stringify([cid, turn.runId, turn.id, text]);
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    const id = request.current.id;
    edited.current++;
    setBusy(true);
    setStatus('groups.steerPending');
    try {
      const result = await steerGroup(cid, turn.runId, turn.id, id, text, { assistantId, spaceId });
      if (!current()) return;
      draftId.current = result.consumed ? undefined : id;
      setActiveDraftId(result.consumed ? undefined : id);
      if (!result.uncertain) request.current = undefined;
      if (result.consumed) {
        setContent(value => value === text ? '' : value);
        setDrafts(list => list.filter(item => item.requestId !== id));
      } else {
        const uncertain = Boolean(result.uncertain);
        setDrafts(list => list.some(item => item.requestId === id)
          ? list.map(item => item.requestId === id ? { ...item, uncertain } : item)
          : [{ requestId: id, content: text, uncertain }, ...list]);
      }
      setStatus(result.consumed ? 'groups.steerDone' : result.uncertain ? 'groups.steerUncertain' : 'groups.steerMissed');
    } catch {
      if (current()) setStatus('groups.steerUncertain');
    } finally {
      inFlight.current = false;
      if (current()) setBusy(false);
    }
  }
  return { busy, status, send, dismiss, choose, drafts, activeDraftId };
}

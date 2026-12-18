import { assistantProse } from './assistantProse';
import { useEffect, useRef, useState } from 'react';
import { z } from 'zod';
import { readCognitionDestination, readOntologyMd, rollbackOntologyMd, type CognitionDestination } from '../api/cognitionOntology';
import type { useI18n } from '../i18n';
import { SharedButton } from './SharedFormControls';

type Labels = ReturnType<typeof useI18n>['t'];
type Account = { current: number };
const version = z.number().int().positive();
const ontologyId = z.string().regex(/^[A-Za-z0-9_-]{1,120}$/);
const rollback = z.object({ ontologyId, targetVersion: version, appliedVersion: version })
  .refine(hint => hint.appliedVersion === hint.targetVersion + 1);
const saveReceipt = z.object({
  target: z.literal('ontology'), id: z.string(), summary: z.string(), version,
  outcome: z.literal('ontology-saved'), mdRollback: rollback.optional(),
});
const fallbackSaveReceipt = z.object({
  target: z.string().optional(),
  home: z.string().optional(),
  id: z.string().optional().default(''),
  summary: z.string().optional().default(''),
  version: version.optional(),
  outcome: z.string().optional().default(''),
}).passthrough();
const citation = z.object({
  asset_id: z.string(),
  record_id: z.string().optional(),
  title: z.string(),
  home: z.enum(['ontology', 'skill']),
  home_label: z.string().optional(),
  home_kind: z.string().optional(),
  home_id: z.string().optional(),
  home_title: z.string().optional(),
  skill_id: z.string().optional(),
  version: z.string().optional().default(''),
  scope: z.string().optional(),
  match_method: z.string().optional(),
  projection_id: z.string().optional(),
});
const mdRef = /^md(?:(?:-(?:rule|entity|concept)):([A-Za-z0-9_-]{1,120}):[^\x00-\x1f\x7f/\\@\[\]]{1,160}|:([A-Za-z0-9_-]{1,120}))$/;
const ONTOLOGY_MARKER_RE = /\[\[ontology:([A-Za-z0-9_-]{1,120})\/([^\[\]@\n]{1,296})@([1-9]\d{0,8})\]\]/g;
const CODE_SEGMENT_RE = /```[\s\S]*?(?:```|$)|`[^`\n]+`/g;

function splitCodeSegments(raw: string): Array<{ text: string; offset: number; code: boolean }> {
  const segments: Array<{ text: string; offset: number; code: boolean }> = [];
  let cursor = 0;
  for (const match of raw.matchAll(CODE_SEGMENT_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) segments.push({ text: raw.slice(cursor, start), offset: cursor, code: false });
    segments.push({ text: match[0], offset: start, code: true });
    cursor = start + match[0].length;
  }
  if (cursor < raw.length) segments.push({ text: raw.slice(cursor), offset: cursor, code: false });
  return segments;
}

function fallbackReceiptLabel(
  receipt: z.output<typeof fallbackSaveReceipt>,
  t: Labels,
): string | null {
  if (receipt.outcome === 'ontology-pending') {
    return t('chat.cognition_save.ontology_pending', '已保存到本体 · 部分内容待回填');
  }
  if (receipt.target === 'candidate') {
    if (receipt.outcome === 'taught-pending-review') {
      return t('chat.cognition_save.state_taught', '已记住 · 待审核');
    }
    if (receipt.outcome === 'fused-update-pending') {
      return t('chat.cognition_save.state_update_pending', '更新待确认 · 当前资产尚未改变');
    }
    if (receipt.outcome === 'merged') {
      return t('chat.cognition_save.state_merged', '已并入待审核建议 · 正式资产未改变');
    }
    return t('chat.cognition_save.state_pending', '等待你确认 · 尚未作为正式认知使用');
  }
  if (receipt.home === 'skill' || receipt.target === 'skill') {
    if (receipt.outcome === 'pending-review' || receipt.outcome === 'fused-update-pending') {
      return t('chat.cognition_save.state_pending', '等待你确认 · 尚未作为正式认知使用');
    }
    if (receipt.outcome === 'already-confirmed') {
      return t('chat.cognition_save.state_existing', '这条内容已确认 · 请查看当前状态');
    }
    return t('chat.cognition_save.skill_saved', '已记录技能认知');
  }
  return null;
}

type InlineOntRef = { moduleId: string; recordId: string; version: number };
type MemoryStage = 'cited' | 'invoked' | 'queried' | 'standing' | 'legacy';
type RecallCardItem = {
  key: string;
  openId: string;
  title: string;
  meta: string;
  pinnedVersion?: number;
  priority: number;
  stage: MemoryStage;
  stageLabel: string;
  order: number;
};

function extractOntologyCitationsForDisplay(raw: string): { bodyText: string; citedRefs: InlineOntRef[] } {
  if (!raw || !raw.includes('[[ontology:')) return { bodyText: raw, citedRefs: [] };
  const withoutClosedFences = raw.replace(/```[\s\S]*?```/g, '');
  const fenceOpenAt = withoutClosedFences.search(/^[ \t]*```/m);
  const scrubbed = (fenceOpenAt >= 0 ? withoutClosedFences.slice(0, fenceOpenAt) : withoutClosedFences)
    .replace(/`[^`\n]+`/g, '');
  const citedRefs: InlineOntRef[] = [];
  const seen = new Set<string>();
  for (const m of scrubbed.matchAll(ONTOLOGY_MARKER_RE)) {
    const [, moduleId, recordId, rawVer] = m;
    const ref = mdRef.exec(recordId);
    const ver = Number(rawVer);
    if (!ref || (ref[1] ?? ref[2]) !== moduleId || !Number.isInteger(ver) || ver < 1) continue;
    const key = `${moduleId}/${recordId}@${ver}`;
    if (seen.has(key)) continue;
    seen.add(key);
    citedRefs.push({ moduleId, recordId, version: ver });
  }
  if (!citedRefs.length) return { bodyText: raw, citedRefs: [] };
  const fencesClosed = (raw.match(/^[ \t]*```/gm) || []).length % 2 === 0;
  if (!fencesClosed) return { bodyText: raw, citedRefs };

  const lines = raw.split(/\r?\n/);
  let cut = lines.length;
  let strippedCount = 0;
  const lineRe = new RegExp(ONTOLOGY_MARKER_RE.source);
  const stripRe = new RegExp(ONTOLOGY_MARKER_RE.source, 'g');
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i];
    if (!line.trim()) { cut = i; continue; }
    if (!lineRe.test(line)) break;
    const leftover = line.replace(/^\s*(?:[-*•]\s*)?/, '').replace(stripRe, '').replace(/[\s,，、;；·|]+/g, '');
    if (leftover !== '') break;
    strippedCount += 1;
    cut = i;
  }
  if (strippedCount > 0) {
    const bodyLines = lines.slice(0, cut);
    while (bodyLines.length && !bodyLines[bodyLines.length - 1].trim()) bodyLines.pop();
    const bodyText = bodyLines.join('\n');
    if (bodyText.trim()) return { bodyText, citedRefs };
  }
  return { bodyText: raw, citedRefs };
}

function fallbackOntologyTitle(recordId: string, t: Labels): string {
  const match = /^md-(?:rule|entity|concept):[^:]+:(.+)$/.exec(recordId.trim());
  if (match) {
    const label = match[1].trim();
    if (label && !/^[rec]_[0-9a-f]{8}$/i.test(label)) return label;
  }
  return t('chat.ontology_citation_open', '查看本体依据');
}

function classifyMemoryStage(
  item: z.output<typeof citation>,
  cited: boolean,
  t: Labels,
): { priority: number; stage: MemoryStage; stageLabel: string } {
  if (cited) return { priority: 0, stage: 'cited', stageLabel: t('chat.recall.stage_cited', '本轮引用') };
  const scope = String(item.scope || '');
  const method = String(item.match_method || '');
  const pid = String(item.projection_id || '');
  if (item.home === 'skill' && (method === 'skill_invoked' || scope === 'skill_invoked')) {
    return { priority: 1, stage: 'invoked', stageLabel: t('chat.recall.stage_skill_invoked', '已调用') };
  }
  if (item.home === 'ontology' && (scope === 'ontology_query' || method === 'ontology' || pid.startsWith('ont-read-'))) {
    return { priority: 2, stage: 'queried', stageLabel: t('chat.recall.stage_queried', '按需查阅') };
  }
  if (item.home === 'ontology' && (scope === 'standing' || method === 'standing_preference' || pid.startsWith('standing-'))) {
    return { priority: 3, stage: 'standing', stageLabel: t('chat.recall.stage_standing', '自动带入') };
  }
  return { priority: 4, stage: 'legacy', stageLabel: '' };
}

type Rollback = z.output<typeof rollback>;
type UndoState = 'checking' | 'ready' | 'working' | 'done' | 'blocked' | 'error';

function undoState(doc: Awaited<ReturnType<typeof readOntologyMd>>, hint: Rollback): UndoState {
  if (doc.versions.some(entry => entry.version === hint.appliedVersion + 1
      && entry.summary === `回退到 v${hint.targetVersion}`)) return 'done';
  return doc.parsed.meta.version === hint.appliedVersion ? 'ready' : 'blocked';
}

function OntologyUndo({ hint, t, account }: { hint: Rollback; t: Labels; account: Account }) {
  const [state, setState] = useState<UndoState>('checking');
  const mounted = useRef(false);
  const { ontologyId, targetVersion, appliedVersion } = hint;

  useEffect(() => {
    mounted.current = true;
    let cancelled = false;
    const generation = account.current;
    const current = () => !cancelled && account.current === generation;
    setState('checking');
    void readOntologyMd(ontologyId).then(doc => {
      if (current()) setState(undoState(doc, { ontologyId, targetVersion, appliedVersion }));
    }, () => { if (current()) setState('error'); });
    return () => { cancelled = true; mounted.current = false; };
  }, [account, ontologyId, targetVersion, appliedVersion]);

  const undo = async () => {
    if (state !== 'ready' && state !== 'error') return;
    const generation = account.current;
    const current = () => mounted.current && account.current === generation;
    setState('working');
    try {
      const doc = await readOntologyMd(ontologyId);
      if (!current()) return;
      const next = undoState(doc, hint);
      if (next !== 'ready') { setState(next); return; }
      await rollbackOntologyMd(doc, targetVersion);
      if (current()) setState('done');
    } catch (cause) {
      if (!current()) return;
      const code = (cause as { code?: string })?.code;
      setState(code === 'baseline_changed' || code === 'not_found' || code === 'version_conflict' ? 'blocked' : 'error');
    }
  };

  return <>
    <SharedButton role="ghost" className="text-button" label={state === 'done'
      ? t('chat.cognition_save.undo_done') : t('chat.cognition_save.undo')}
      disabled={state !== 'ready' && state !== 'error'} onClick={() => void undo()}
      attrs={{ 'data-thread-ontology-undo': ontologyId, 'aria-busy': state === 'checking' || state === 'working' ? 'true' : undefined }} />
    {state === 'blocked' && <span role="status">{t('chat.cognition_save.undo_blocked')}</span>}
    {state === 'error' && <span role="alert">{t('chat.cognition_save.undo_failed')}</span>}
  </>;
}

export function BotMessageCognition({ message, text, t, account, onOpen, readOnly }: {
  readOnly: boolean;
  message: Record<string, unknown>;
  text: string;
  t: Labels;
  account: Account;
  onOpen: (destination: CognitionDestination) => void;
}) {
  const [error, setError] = useState(false);
  const request = useRef(0);
  useEffect(() => () => { request.current += 1; }, []);

  const open = async (id: string, version?: number) => {
    const token = ++request.current;
    const generation = account.current;
    const current = () => request.current === token && account.current === generation;
    setError(false);
    try {
      const destination = await readCognitionDestination(id, version);
      if (current()) onOpen(destination);
    } catch {
      if (current()) setError(true);
    }
  };

  const rawCitations = Array.isArray(message.recall_citations) ? message.recall_citations : [];
  const receipts = Array.isArray(message.cognition_save_receipts) ? message.cognition_save_receipts : [];
  const parsedCitations = rawCitations.flatMap(row => {
    const parsed = citation.safeParse(row);
    return parsed.success ? [parsed.data] : [];
  });

  const { bodyText, citedRefs } = extractOntologyCitationsForDisplay(assistantProse(text));
  const titleMap = new Map<string, string>();
  for (const item of parsedCitations) {
    const label = String(item.home_title || item.title || '').trim();
    if (!label) continue;
    for (const idKey of [item.record_id, item.asset_id, item.home_id]) {
      if (idKey && !titleMap.has(idKey)) titleMap.set(idKey, label);
    }
  }

  const parts: Array<string | ReturnType<typeof citationButton>> = [];
  function citationButton(id: string, label: string, version?: number, key = id) {
    return <SharedButton key={key} role="ghost" className="text-button thread-ontology-citation" label={label}
      attrs={{ 'data-thread-ontology-citation': id, title: label }} onClick={() => void open(id, version)} />;
  }
  for (const segment of splitCodeSegments(bodyText)) {
    if (segment.code || !segment.text.includes('[[ontology:')) {
      parts.push(segment.text);
      continue;
    }
    let offset = 0;
    for (const marker of segment.text.matchAll(new RegExp(ONTOLOGY_MARKER_RE.source, 'g'))) {
      const [match, moduleId, recordId, rawVersion] = marker;
      const ref = mdRef.exec(recordId);
      if (!ref || (ref[1] ?? ref[2]) !== moduleId) continue;
      const label = titleMap.get(recordId) || fallbackOntologyTitle(recordId, t);
      const ver = Number(rawVersion);
      const markerIndex = marker.index ?? 0;
      parts.push(
        segment.text.slice(offset, markerIndex),
        citationButton(recordId, `${label} · v${ver}`, ver, String(segment.offset + markerIndex)),
      );
      offset = markerIndex + match.length;
    }
    parts.push(segment.text.slice(offset));
  }

  // Merge inline citations and backend recall_citations into one unified card, sorted by stage priority.
  const citedById = new Map<string, InlineOntRef>();
  for (const ref of citedRefs) citedById.set(ref.recordId, ref);
  const recallItems: RecallCardItem[] = [];
  const seenOpenKeys = new Set<string>();
  const matchedCitedIds = new Set<string>();

  for (const [idx, item] of parsedCitations.entries()) {
    const rawSkillId = String(item.home_id || item.skill_id || item.asset_id).trim();
    const openId = item.home === 'skill'
      ? (item.asset_id.startsWith('skill-') || item.asset_id.startsWith('skill:')
          ? item.asset_id
          : rawSkillId.startsWith('skill-') || rawSkillId.startsWith('skill:')
            ? rawSkillId
            : rawSkillId ? `skill:${rawSkillId}` : '')
      : String(item.record_id || item.asset_id);
    if (!openId) continue;
    if (item.home === 'ontology' && !mdRef.test(openId) && !item.record_id) continue;
    const matchedRef = citedById.get(item.record_id || '') || citedById.get(item.asset_id) || citedById.get(item.home_id || '');
    if (matchedRef) matchedCitedIds.add(matchedRef.recordId);
    const stageMeta = classifyMemoryStage(item, Boolean(matchedRef), t);
    const pinnedVersion = item.home === 'ontology' ? matchedRef?.version : undefined;
    const dedupKey = `${item.home}:${openId}:${pinnedVersion ?? ''}`;
    if (seenOpenKeys.has(dedupKey)) continue;
    seenOpenKeys.add(dedupKey);
    const homeLabel = item.home_label || (item.home === 'skill'
      ? t('cognition.tab_skill', '认知技能')
      : t('cognition.tab_ontology', '本体'));
    const versionTag = matchedRef
      ? `v${matchedRef.version}`
      : (/^[1-9]\d{0,8}$/.test(item.version) ? `v${item.version}` : '');
    recallItems.push({
      key: dedupKey,
      openId,
      title: String(item.home_title || item.title).trim(),
      meta: [homeLabel, versionTag].filter(Boolean).join(' · '),
      pinnedVersion,
      priority: stageMeta.priority,
      stage: stageMeta.stage,
      stageLabel: stageMeta.stageLabel,
      order: idx,
    });
  }

  for (const ref of citedRefs) {
    if (matchedCitedIds.has(ref.recordId)) continue;
    const dedupKey = `ontology:${ref.recordId}:${ref.version}`;
    if (seenOpenKeys.has(dedupKey)) continue;
    seenOpenKeys.add(dedupKey);
    const homeLabel = t('cognition.tab_ontology', '本体');
    recallItems.push({
      key: dedupKey,
      openId: ref.recordId,
      title: fallbackOntologyTitle(ref.recordId, t),
      meta: [homeLabel, `v${ref.version}`].filter(Boolean).join(' · '),
      pinnedVersion: ref.version,
      priority: 0,
      stage: 'cited',
      stageLabel: t('chat.recall.stage_cited', '本轮引用'),
      order: recallItems.length,
    });
  }

  recallItems.sort((a, b) => (a.priority - b.priority) || (a.order - b.order));
  const citedCount = recallItems.filter(item => item.stage === 'cited').length;
  const skillCount = recallItems.filter(item => item.stage === 'invoked').length;
  const totalCount = recallItems.length;
  const summaryParts = [
    citedCount > 0 ? t('chat.recall.memory_card_cited_count', '引用 {n} 条', { n: String(citedCount) }) : '',
    skillCount > 0 ? t('chat.recall.memory_card_skills_count', '调用技能 {n} 个', { n: String(skillCount) }) : '',
    totalCount > 0 && (totalCount > citedCount + skillCount || (citedCount === 0 && skillCount === 0))
      ? t('chat.recall.memory_card_brought', '关联 {n} 条', { n: String(totalCount) })
      : '',
  ].filter(Boolean).join(' · ');

  return <>
    {text && <p className="message-body">{parts}</p>}
    {recallItems.length > 0 && <details className="thread-recall-card" data-thread-recall-card>
      <summary className="thread-recall-summary">
        <span className="thread-recall-title">{t('chat.recall.memory_card_title', '本次关联的知识')}</span>
        {summaryParts && <span className="thread-recall-counts">{summaryParts}</span>}
      </summary>
      <div className="thread-recall-list">
        {recallItems.map(item => <div key={item.key} className="thread-recall-row">
          <SharedButton role="ghost" className="text-button" label={item.title}
            attrs={{ 'data-thread-recall-open': item.openId }}
            onClick={() => void open(item.openId, item.pinnedVersion)} />
          {item.meta && <span className="thread-recall-meta">{item.meta}</span>}
          {item.stageLabel && <span className={`thread-recall-stage is-${item.stage}`}>{item.stageLabel}</span>}
        </div>)}
      </div>
    </details>}
    {receipts.map((row, index) => {
      const parsed = saveReceipt.safeParse(row);
      if (parsed.success && mdRef.test(parsed.data.id)) {
        const receipt = parsed.data;
        const hint = receipt.mdRollback;
        return <div key={`${receipt.id}:${receipt.version}:${index}`} className="message-meta" data-thread-ontology-receipt>
          <span>{t('chat.cognition_save.ontology_saved')} · v{receipt.version}{receipt.summary && ` · ${receipt.summary}`}</span>
          <SharedButton role="ghost" className="text-button" label={t('chat.cognition_save.open_ontology')}
            onClick={() => void open(receipt.id, receipt.version)} />
          {!readOnly && hint && receipt.id === `md:${hint.ontologyId}` && receipt.version === hint.appliedVersion &&
            <OntologyUndo hint={hint} t={t} account={account} />}
        </div>;
      }
      const fallback = fallbackSaveReceipt.safeParse(row);
      if (!fallback.success) return null;
      const label = fallbackReceiptLabel(fallback.data, t);
      if (!label) return null;
      const receipt = fallback.data;
      return <div
        key={`receipt:${receipt.target || receipt.home || 'cognition'}:${receipt.id || index}:${index}`}
        className="message-meta"
        data-thread-cognition-receipt={receipt.outcome || receipt.target || receipt.home || 'info'}
      >
        <span>
          {label}
          {receipt.version ? ` · v${receipt.version}` : ''}
          {receipt.summary ? ` · ${receipt.summary}` : ''}
        </span>
      </div>;
    })}
    {error && <p className="message-body" role="alert">{t('chat.cognition_save.link_unavailable')}</p>}
  </>;
}

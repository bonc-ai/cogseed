import { useMemo, useRef } from 'react';
import { renderMarkdown } from './markdown';
import { documentButton } from './documentControls';

const flashTimers = new WeakMap<HTMLElement, number>();

function flashNode(el: HTMLElement) {
  const prev = flashTimers.get(el);
  if (prev !== undefined) window.clearTimeout(prev);
  el.classList.remove('is-flash');
  void el.offsetWidth;
  el.scrollIntoView({ behavior: 'smooth', block: 'center' });
  el.classList.add('is-flash');
  flashTimers.set(el, window.setTimeout(() => {
    el.classList.remove('is-flash');
    flashTimers.delete(el);
  }, 1_200));
}

type WikiKind = 'entity' | 'ontology' | 'skill';
type Reference = { kind: WikiKind | 'source'; target: string; anchor?: string };

function parseOntologyRefTarget(value: string): { target: string; anchor?: string } {
  const hashIdx = value.indexOf('#');
  if (hashIdx < 0) return { target: value.trim() };
  const target = value.slice(0, hashIdx).trim();
  const anchor = value.slice(hashIdx + 1).trim();
  return anchor ? { target, anchor } : { target };
}

function wikiReference(value: string): Reference {
  const prefixed = /^(skill|ontology):(.+)$/i.exec(value.trim());
  if (!prefixed) return { kind: 'entity', target: value.trim() };
  const kind = prefixed[1].toLowerCase() as 'skill' | 'ontology';
  if (kind === 'ontology') {
    const parsed = parseOntologyRefTarget(prefixed[2]);
    return { kind: 'ontology', target: parsed.target, ...(parsed.anchor ? { anchor: parsed.anchor } : {}) };
  }
  return { kind: 'skill', target: prefixed[2].trim() };
}

function highlightTextNodes(content: DocumentFragment, rawQuery: string) {
  const clean = rawQuery.replace(/^(?:适用(?:条件|范围|场景)?|condition)\s*[：:]\s*/i, '').trim();
  if (!clean) return;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(escaped, 'gi');
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement?.closest('pre,code,a,button,textarea,mark,.cognition-ontmd-wikilink,.cognition-ontmd-cite')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const raw = node.data;
    matcher.lastIndex = 0;
    if (!matcher.test(raw)) continue;
    matcher.lastIndex = 0;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of raw.matchAll(matcher)) {
      if (match.index === undefined) continue;
      if (match.index > cursor) fragment.append(raw.slice(cursor, match.index));
      const mark = document.createElement('mark');
      mark.className = 'cognition-ontmd-search-hl';
      mark.textContent = match[0];
      fragment.append(mark);
      cursor = match.index + match[0].length;
    }
    if (cursor < raw.length) fragment.append(raw.slice(cursor));
    node.replaceWith(fragment);
  }
}

function referenceDocument(markdown: string, title: string, highlightQuery?: string) {
  const prepared = markdown.replace(/\s*<!--\s*@?id\s*:\s*([a-z0-9_-]{4,40})\s*-->/gi, (_, anchorId: string) =>
    ` %%ONTMD_ANCHOR:${anchorId}%%`,
  );
  const template = document.createElement('template');
  template.innerHTML = renderMarkdown(prepared).replace(
    /%%ONTMD_ANCHOR:([a-z0-9_-]{4,40})%%/gi,
    (_, anchorId: string) => `<span class="cognition-ontmd-anchor" data-ontmd-anchor="${anchorId}" aria-hidden="true"></span>`,
  );
  const content = template.content;

  const leading = content.firstElementChild;
  if (leading?.tagName === 'H1' && leading.textContent?.trim() === title.trim()) leading.remove();
  for (const heading of content.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const anchorEl = heading.querySelector<HTMLElement>('.cognition-ontmd-anchor[data-ontmd-anchor]');
    if (anchorEl?.dataset.ontmdAnchor) heading.dataset.ontmdAnchor = anchorEl.dataset.ontmdAnchor;
    heading.dataset.ontmdHeading = (heading.textContent ?? '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').replace(/\[S\d+\]/g, '').trim();
  }
  for (const tr of content.querySelectorAll<HTMLElement>('tr')) {
    if (tr.querySelector('th') && !tr.querySelector('td')) continue;
    const firstCell = tr.querySelector('td');
    if (!firstCell) continue;
    const anchorEl = firstCell.querySelector<HTMLElement>('.cognition-ontmd-anchor[data-ontmd-anchor]');
    if (anchorEl?.dataset.ontmdAnchor) tr.dataset.ontmdAnchor = anchorEl.dataset.ontmdAnchor;
    const cellText = (firstCell.textContent ?? '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').replace(/\[S\d+\]/g, '').trim();
    if (cellText) tr.dataset.ontmdHeading = cellText;
  }
  for (const row of content.querySelectorAll<HTMLElement>('li')) {
    const text = row.textContent ?? '';
    const tag = /^\s*\[(S\d+)\]/.exec(text)?.[1];
    if (tag) {
      row.dataset.ontmdSource = tag;
      continue;
    }
    const anchorEl = row.querySelector<HTMLElement>('.cognition-ontmd-anchor[data-ontmd-anchor]');
    if (anchorEl?.dataset.ontmdAnchor) row.dataset.ontmdAnchor = anchorEl.dataset.ontmdAnchor;
    const cleanLi = text.replace(/^\s*\[[ xX]\]\s*/, '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').replace(/\s*\[S\d+\]\s*/g, '').trim();
    if (cleanLi) row.dataset.ontmdHeading = cleanLi;
  }

  const references: Reference[] = [];
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement?.closest('pre,code,a,button,textarea')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT;
    },
  });
  const textNodes: Text[] = [];
  while (walker.nextNode()) textNodes.push(walker.currentNode as Text);
  for (const node of textNodes) {
    const raw = node.data;
    const inSourceDef = Boolean(node.parentElement?.closest('[data-ontmd-source]'));
    const pattern = /\[\[([^\]]+)\]\]|\[(S\d+)\]/g;
    const fragment = document.createDocumentFragment();
    let cursor = 0;
    for (const match of raw.matchAll(pattern)) {
      if (match[2] && inSourceDef) continue;
      const ref: Reference = match[2] ? { kind: 'source', target: match[2] } : wikiReference(match[1]);
      if (!ref.target) continue;
      const source = ref.kind === 'source';
      const label = source
        ? `[${ref.target}]`
        : ref.kind === 'ontology' && ref.anchor
          ? `${ref.target}#${ref.anchor}`
          : ref.target;
      const button = document.createElement('template');
      button.innerHTML = documentButton({
        label,
        className: source ? 'cognition-ontmd-cite' : `cognition-ontmd-wikilink is-${ref.kind}`,
        role: 'ghost',
        attrs: {
          'data-ontmd-ref': String(references.push(ref) - 1),
          ...(source
            ? { 'data-ontmd-cite': ref.target }
            : {
                'data-ontmd-wikilink': ref.kind,
                'data-ontmd-target': ref.target,
                ...(ref.anchor ? { 'data-ontmd-ref-anchor': ref.anchor } : {}),
              }),
        },
      });
      fragment.append(raw.slice(cursor, match.index), button.content);
      cursor = match.index + match[0].length;
    }
    if (cursor) {
      fragment.append(raw.slice(cursor));
      node.replaceWith(fragment);
    }
  }
  if (highlightQuery) highlightTextNodes(content, highlightQuery);
  return { html: template.innerHTML, references };
}

export function OntologyMarkdown({ markdown, title, highlightQuery, onOpenOntology, onOpenSkill }: {
  markdown: string;
  title: string;
  highlightQuery?: string;
  onOpenOntology?: (id: string, anchor?: string) => void;
  onOpenSkill?: (skillId: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const { html, references } = useMemo(
    () => referenceDocument(markdown, title, highlightQuery),
    [highlightQuery, markdown, title],
  );
  return <div ref={host} className="cognition-ontmd-prose markdown-body" data-ontology-ontmd-prose
    dangerouslySetInnerHTML={{ __html: html }}
    onClick={event => {
      const button = event.target instanceof Element ? event.target.closest<HTMLElement>('button[data-ontmd-ref]') : null;
      const ref = button ? references[Number(button.dataset.ontmdRef)] : undefined;
      if (!ref) return;
      if (ref.kind === 'skill') { onOpenSkill?.(ref.target); return; }
      if (ref.kind === 'ontology') { onOpenOntology?.(ref.target, ref.anchor); return; }
      const candidates = Array.from(host.current?.querySelectorAll<HTMLElement>('[data-ontmd-anchor],[data-ontmd-heading]') ?? []);
      const target = ref.kind === 'source'
        ? host.current?.querySelector<HTMLElement>(`[data-ontmd-source="${ref.target}"]`)
        : candidates.find(el => el.dataset.ontmdAnchor === ref.target)
          ?? candidates.find(el => el.dataset.ontmdHeading === ref.target)
          ?? candidates.find(el => el.dataset.ontmdHeading?.includes(ref.target));
      if (!target) return;
      flashNode(target);
    }} />;
}

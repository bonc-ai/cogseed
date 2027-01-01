import { useMemo, type MouseEvent } from 'react';
import { renderMarkdown } from './markdown';

export type MarkdownHeadingItem = {
  id: string;
  level: 2 | 3;
  text: string;
  line?: number;
};

function highlightTextNodes(content: DocumentFragment, rawQuery: string) {
  const clean = rawQuery.replace(/^(?:适用(?:条件|范围|场景)?|condition)\s*[：:]\s*/i, '').trim();
  if (!clean) return;
  const escaped = clean.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const matcher = new RegExp(escaped, 'gi');
  const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      return node.parentElement?.closest('pre,code,a,button,textarea,mark')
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

const SOURCE_ENTRY_LINE_RE = /^[-*]\s+(?:\*\*)?\[S\d+\](?:\*\*)?(?:\s|$)/;

function stripSourcesSection(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const out: string[] = [];
  let inFence = false;
  let skippingSources = false;
  let inSourceItem = false;
  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      if (skippingSources) {
        skippingSources = false;
        inSourceItem = false;
      }
      out.push(line);
      continue;
    }
    if (!inFence) {
      const h2Match = /^##\s+(.+?)\s*$/.exec(line);
      if (h2Match) {
        const heading = h2Match[1].replace(/<!--[\s\S]*?-->/g, '').trim().toLowerCase();
        if (/^(?:来源登记|来源|sources?)$/.test(heading)) {
          skippingSources = true;
          inSourceItem = false;
          continue;
        }
        skippingSources = false;
        inSourceItem = false;
      } else if (/^#\s+/.test(line)) {
        skippingSources = false;
        inSourceItem = false;
      } else if (skippingSources) {
        const trimmed = line.trim();
        if (!trimmed) {
          inSourceItem = false;
          continue;
        }
        if (SOURCE_ENTRY_LINE_RE.test(trimmed)) {
          inSourceItem = true;
          continue;
        }
        if (inSourceItem && /^\s{2,}/.test(line)) {
          continue;
        }
        skippingSources = false;
        inSourceItem = false;
        if (out.length > 0 && out[out.length - 1].trim() !== '') out.push('');
      }
    }
    if (!skippingSources) out.push(line);
  }
  return out.join('\n').trimEnd();
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

export function encodeUtf8Hex(value: string): string {
  const bytes = utf8Encoder.encode(value);
  let hex = '';
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function decodeUtf8Hex(hex: string): string {
  if (!hex || hex.length % 2 !== 0 || !/^[0-9a-f]+$/i.test(hex)) {
    throw new Error('Invalid UTF-8 hex');
  }
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i += 1) {
    bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return utf8Decoder.decode(bytes);
}

export function cleanOntologyInlineLine(line: string, enableInlineRefs: boolean): string {
  const cleaned = line.split(/(`[^`]*`)/g).map((part, idx) => {
    if (idx % 2 === 1) return part;
    return part
      .replace(/\[\[(ontology:|skill:)?([^\]]+)\]\]/gi, (_, prefix: string | undefined, inner: string) => {
        const pipeIdx = inner.indexOf('|');
        const rawTarget = (pipeIdx >= 0 ? inner.slice(0, pipeIdx) : inner).trim();
        const label = (pipeIdx >= 0 ? inner.slice(pipeIdx + 1) : rawTarget).trim() || rawTarget;
        if (enableInlineRefs && prefix && rawTarget) {
          const kind = prefix.toLowerCase().startsWith('skill') ? 'skill' : 'ontology';
          return `%%ONTMD_REF:${kind}:${encodeUtf8Hex(rawTarget)}:${encodeUtf8Hex(label)}%%`;
        }
        return label;
      })
      .replace(/\s*\[S\d+\](?!\()/g, '');
  }).join('');
  return cleaned.replace(/[ \t]+$/g, '');
}

const LEGACY_RULE_META_QUOTE_RE = /^>\s*(适用条件|适用范围|适用场景|适用|例外|condition|when|applies\s+when|exception)\s*[：:]\s*(.+)$/i;

function normalizeLegacyRuleMetaQuote(line: string): string | null {
  const match = LEGACY_RULE_META_QUOTE_RE.exec(line.trim());
  if (!match) return null;
  const label = match[1].trim();
  const value = match[2].trim();
  const sep = /[\u4e00-\u9fff]/.test(label) ? '：' : ': ';
  return `- **${label}**${sep}${value}`;
}

function prepareOntologyMarkdown(markdown: string, enableInlineRefs: boolean): string {
  const withoutSources = stripSourcesSection(markdown);
  const lines = withoutSources.split('\n');
  const out: string[] = [];
  let inFence = false;
  let lastWasRuleMeta = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    if (/^\s*```/.test(rawLine)) {
      inFence = !inFence;
      lastWasRuleMeta = false;
      out.push(rawLine);
      continue;
    }
    if (inFence) {
      out.push(rawLine);
      continue;
    }
    const cleaned = cleanOntologyInlineLine(rawLine, enableInlineRefs);
    const normalizedMeta = normalizeLegacyRuleMetaQuote(cleaned);
    if (normalizedMeta) {
      const prev = out.length > 0 ? out[out.length - 1].trim() : '';
      if (prev && !lastWasRuleMeta && !/^[-*]\s+/.test(prev) && !/^#{1,6}\s+/.test(prev)) {
        out.push('');
      }
      out.push(normalizedMeta);
      lastWasRuleMeta = true;
      continue;
    }
    if (lastWasRuleMeta) {
      const trimmed = cleaned.trim();
      if (trimmed && !/^[-*]\s+/.test(trimmed) && !/^#{1,6}\s+/.test(trimmed)) {
        out.push('');
      }
      lastWasRuleMeta = false;
    }
    out.push(cleaned);
  }
  return out.join('\n');
}

/** Extract clean H2/H3 outline entries directly from raw Markdown text. */
export function extractMarkdownHeadings(markdown: string, stripSources = true): MarkdownHeadingItem[] {
  const source = stripSources ? stripSourcesSection(markdown) : markdown;
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const headings: MarkdownHeadingItem[] = [];
  let inFence = false;
  let seq = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const level = match[1].length as 2 | 3;
    const text = match[2]
      .replace(/<!--[\s\S]*?-->/g, '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]|]+)(?:\|([^\]]+))?\]\]/gi, (_, target: string, alias?: string) => (alias || target).trim())
      .replace(/\s*\[S\d+\](?!\()/g, '')
      .replace(/`([^`]+)`/g, '$1')
      .trim();
    if (!text) continue;
    seq += 1;
    headings.push({ id: `ontmd-toc-${seq}`, level, text, line: i + 1 });
  }
  return headings;
}

function escapeHtmlAttr(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => (
    ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '"' ? '&quot;' : '&#39;'
  ));
}

export function replaceInlineRefPlaceholders(html: string): string {
  return html.replace(
    /%%ONTMD_REF:(skill|ontology):([0-9a-f]+):([0-9a-f]+)%%/g,
    (match, kind: string, targetEnc: string, labelEnc: string) => {
      try {
        const target = decodeUtf8Hex(targetEnc);
        const label = decodeUtf8Hex(labelEnc);
        return `<a href="#cognition-ref" class="cognition-ontmd-inline-ref" data-cognition-inline-kind="${kind}" data-cognition-inline-target="${escapeHtmlAttr(target)}">${escapeHtmlAttr(label)}</a>`;
      } catch {
        return match;
      }
    },
  );
}

function renderDocument(
  markdown: string,
  title: string,
  highlightQuery?: string,
  stripOntologyMarkers?: boolean,
  enableInlineRefs = false,
) {
  const normalized = stripOntologyMarkers ? prepareOntologyMarkdown(markdown, enableInlineRefs) : markdown;
  const prepared = normalized.replace(/\s*<!--\s*@?id\s*:\s*([a-z0-9_-]{4,40})\s*-->/gi, (_, anchorId: string) =>
    ` %%ONTMD_ANCHOR:${anchorId}%%`,
  );
  const template = document.createElement('template');
  let html = renderMarkdown(prepared).replace(
    /%%ONTMD_ANCHOR:([a-z0-9_-]{4,40})%%/gi,
    (_, anchorId: string) => `<span class="cognition-ontmd-anchor" data-ontmd-anchor="${anchorId}" aria-hidden="true"></span>`,
  );
  if (enableInlineRefs) {
    html = replaceInlineRefPlaceholders(html);
  }
  template.innerHTML = html;
  const content = template.content;

  const leading = content.firstElementChild;
  if (leading?.tagName === 'H1' && leading.textContent?.trim() === title.trim()) leading.remove();
  let tocSeq = 0;
  for (const heading of content.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')) {
    const anchorEl = heading.querySelector<HTMLElement>('.cognition-ontmd-anchor[data-ontmd-anchor]');
    if (anchorEl?.dataset.ontmdAnchor) heading.dataset.ontmdAnchor = anchorEl.dataset.ontmdAnchor;
    heading.dataset.ontmdHeading = (heading.textContent ?? '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').replace(/\[S\d+\]/g, '').trim();
    if (heading.tagName === 'H2' || heading.tagName === 'H3') {
      tocSeq += 1;
      heading.dataset.ontmdTocId = `ontmd-toc-${tocSeq}`;
    }
  }
  for (const table of content.querySelectorAll<HTMLTableElement>('table')) {
    if (table.parentElement?.classList.contains('cognition-ontmd-table-wrap')) continue;
    const wrapper = document.createElement('div');
    wrapper.className = 'cognition-ontmd-table-wrap';
    table.replaceWith(wrapper);
    wrapper.append(table);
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
    const anchorEl = row.querySelector<HTMLElement>('.cognition-ontmd-anchor[data-ontmd-anchor]');
    if (anchorEl?.dataset.ontmdAnchor) row.dataset.ontmdAnchor = anchorEl.dataset.ontmdAnchor;
    const cleanLi = text.replace(/^\s*\[[ xX]\]\s*/, '')
      .replace(/\[\[(?:ontology:|skill:)?([^\]]+)\]\]/gi, '$1').replace(/\s*\[S\d+\]\s*/g, '').trim();
    if (cleanLi) row.dataset.ontmdHeading = cleanLi;
  }
  if (highlightQuery) highlightTextNodes(content, highlightQuery);
  return template.innerHTML;
}

export function OntologyMarkdown({
  markdown,
  title,
  highlightQuery,
  stripOntologyMarkers,
  onOpenSkill,
  onOpenOntology,
}: {
  markdown: string;
  title: string;
  highlightQuery?: string;
  stripOntologyMarkers?: boolean;
  onOpenSkill?: (skillId: string) => void;
  onOpenOntology?: (ontologyTarget: string) => void;
}) {
  const enableInlineRefs = Boolean(onOpenSkill || onOpenOntology);
  const html = useMemo(
    () => renderDocument(markdown, title, highlightQuery, stripOntologyMarkers, enableInlineRefs),
    [enableInlineRefs, highlightQuery, markdown, stripOntologyMarkers, title],
  );

  const handleClick = (event: MouseEvent<HTMLDivElement>) => {
    const link = (event.target as Element | null)?.closest<HTMLAnchorElement>('a[data-cognition-inline-kind]');
    if (!link) return;
    event.preventDefault();
    const kind = link.dataset.cognitionInlineKind;
    const target = link.dataset.cognitionInlineTarget;
    if (!target) return;
    if (kind === 'skill') onOpenSkill?.(target);
    else if (kind === 'ontology') onOpenOntology?.(target);
  };

  return (
    <div
      className="cognition-ontmd-prose markdown-body"
      data-ontology-ontmd-prose
      onClick={enableInlineRefs ? handleClick : undefined}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/**
 * Markdown-first Ontology model, deterministic parser, serializer, and safe structural mutators.
 *
 * Disk format: `<userCloudRoot>/ontology/<id>/ONTOLOGY.md`
 * Single source of truth for human reading, direct Markdown editing, graph derivation,
 * standing prompt injection, and KSTAR/approval diffs.
 */

import { randomBytes } from 'node:crypto';

export type OntologyMdScope = 'personal' | 'project' | 'workspace';
export type OntologyMdAccess = 'task' | 'owner_only';
export type OntologyMdStatus = 'active' | 'archived';

export interface OntologyMdLink {
  target: string;
  relation: string;
}

export interface OntologyMdMeta {
  id: string;
  title: string;
  description: string;
  scope: OntologyMdScope;
  scopeId?: string;
  access: OntologyMdAccess;
  status: OntologyMdStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  links: OntologyMdLink[];
}

export interface OntologyMdConcept {
  anchorId?: string;
  name: string;
  description: string;
  boundary: string;
}

export interface OntologyMdRelation {
  predicate: string;
  target: string;
  targetKind: 'entity' | 'ontology' | 'skill';
  status?: string;
  note?: string;
  sources: string[];
}

export interface OntologyMdFact {
  key: string;
  value: string;
  status?: string;
  sources: string[];
}

export interface OntologyMdEntity {
  anchorId?: string;
  name: string;
  entityType: string;
  summary: string;
  relations: OntologyMdRelation[];
  facts: OntologyMdFact[];
  sources: string[];
}

export interface OntologyMdRule {
  anchorId?: string;
  title: string;
  body: string;
  /** Natural-language applicability condition (e.g. "制作对外演示 PPT 时"); empty/global means unconditional. */
  condition: string;
  exception: string;
  /** Derived automatically from `condition` (never a manual user toggle). */
  unconditional: boolean;
  links: string[];
  sources: string[];
}

export interface OntologyMdIssue {
  text: string;
  resolved: boolean;
  sources: string[];
}

export interface OntologyMdSource {
  tag: string;
  label: string;
}

export interface OntologyMdEdge {
  source: string;
  sourceKind: 'ontology' | 'entity' | 'rule';
  predicate: string;
  target: string;
  targetKind: 'entity' | 'ontology' | 'skill';
  status?: string;
}

export interface ParsedOntologyMd {
  meta: OntologyMdMeta;
  concepts: OntologyMdConcept[];
  entities: OntologyMdEntity[];
  rules: OntologyMdRule[];
  openIssues: OntologyMdIssue[];
  sources: OntologyMdSource[];
  edges: OntologyMdEdge[];
  body: string;
}

export interface OntologyMdVersionEntry {
  version: number;
  at: string;
  actor: 'user' | 'system' | 'migration';
  summary: string;
  sourceRef?: string;
  commandId?: string;
}

export interface OntologyMdDocument {
  id: string;
  raw: string;
  parsed: ParsedOntologyMd;
  versions: OntologyMdVersionEntry[];
}

export interface OntologyMdSummary {
  id: string;
  title: string;
  description: string;
  scope: OntologyMdScope;
  scopeId?: string;
  access: OntologyMdAccess;
  status: OntologyMdStatus;
  version: number;
  createdAt: string;
  updatedAt: string;
  /** Conservative read hint only. Backlink resolution still uses the current document. */
  mayHaveReferences?: boolean;
  counts: {
    concepts: number;
    entities: number;
    relations: number;
    facts: number;
    rules: number;
    openIssues: number;
    sources: number;
  };
}

type SectionKey =
  | 'concepts'
  | 'entities'
  | 'rules'
  | 'legacy_standing'
  | 'legacy_ondemand'
  | 'issues'
  | 'sources';

const SECTION_HEADINGS: Record<SectionKey, string> = {
  concepts: '概念与边界',
  entities: '实体与关系',
  rules: '规则',
  legacy_standing: '规则',
  legacy_ondemand: '规则',
  issues: '待核对与冲突',
  sources: '来源登记',
};

function classifySectionHeading(rawHeading: string): SectionKey | null {
  const clean = rawHeading
    .replace(/（[^）]*）|\([^)]*\)/g, '')
    .trim()
    .toLowerCase();
  const full = rawHeading.trim().toLowerCase();
  if (
    /^(概念与边界|概念|t-?box|concepts?(?:\s+and\s+boundaries)?|vocabulary)$/.test(clean)
    || /(?:^|[\s·、/])(?:t-?box|概念边界|概念与边界|核心概念|概念族)/.test(full)
  ) {
    return 'concepts';
  }
  if (
    /^(实体与关系|实体与事实|已知事实|a-?box|entities?(?:\s+and\s+relations?)?|facts?)$/.test(clean)
    || /(?:^|[\s·、/])(?:a-?box|身份|职业角色|角色与|工作领域|家庭与关系|生活计划|计划结构|优先级与节奏|协作上下文|实体与关系|核心实体)/.test(full)
  ) {
    return 'entities';
  }
  if (
    /^(规则|规则与约束|规则与偏好|r-?box|rules?(?:\s+and\s+constraints?)?)$/.test(clean)
    || /(?:^|[\s·、/])(?:r-?box|规则目录|规则与约束|协作偏好|空间约定|偏好与规则)/.test(full)
  ) {
    return 'rules';
  }
  if (/^(常驻规则|常驻约束|standing\s+rules?)$/.test(clean)) {
    return 'legacy_standing';
  }
  if (/^(按需规则|on-?demand\s+rules?)$/.test(clean)) {
    return 'legacy_ondemand';
  }
  if (
    /^(待核对与冲突|待核对|冲突与未决|open\s+issues?|conflicts?)$/.test(clean)
    || /(?:^|[\s·、/])(?:待核对|未决事项|冲突与未决|未解决)/.test(full)
  ) {
    return 'issues';
  }
  if (/^(来源登记|来源|sources?)$/.test(clean)) {
    return 'sources';
  }
  return null;
}

function splitMarkdownTableCells(line: string): string[] {
  const trimmed = line.trim();
  if (!trimmed.startsWith('|')) return [];
  const inner = trimmed.replace(/^\|/, '').replace(/\|$/, '');
  const protectedInner = inner.replace(/\[\[[^\]]+\]\]/g, (m) => m.replace(/\|/g, '\u0001'));
  return protectedInner.split('|').map((c) => c.replace(/\u0001/g, '|').trim());
}

function stripInlineEmphasis(text: string): string {
  return text.replace(/^\*\*(.+)\*\*$/, '$1').replace(/^__(.+)__$/, '$1').trim();
}

const UNCONDITIONAL_CONDITION_RE = /^(?:全局|始终|始终适用|通用|一直|每次|所有对话|所有任务|所有场景|不限|无条件|all(?:\s+(?:turns?|tasks?|conversations?))?|always|global|general|unconditional)$/i;

export function isUnconditionalRuleCondition(condition: string): boolean {
  const clean = String(condition || '').trim();
  if (!clean) return true;
  return UNCONDITIONAL_CONDITION_RE.test(clean);
}

export function classifyWikiTarget(rawTarget: string): { target: string; targetKind: 'entity' | 'ontology' | 'skill' } {
  const trimmed = rawTarget.trim();
  if (/^skill:/i.test(trimmed)) {
    return { target: trimmed.slice(6).trim(), targetKind: 'skill' };
  }
  if (/^ontology:/i.test(trimmed)) {
    return { target: trimmed.slice(9).trim(), targetKind: 'ontology' };
  }
  return { target: trimmed, targetKind: 'entity' };
}

export function extractSourceTags(text: string): string[] {
  const tags: string[] = [];
  const seen = new Set<string>();
  const re = /\[(S\d+)\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (!seen.has(m[1])) {
      seen.add(m[1]);
      tags.push(m[1]);
    }
  }
  return tags;
}

export function extractWikiLinks(text: string): string[] {
  const links: string[] = [];
  const seen = new Set<string>();
  const re = /\[\[([^\]]+)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const target = m[1].trim();
    if (target && !seen.has(target)) {
      seen.add(target);
      links.push(target);
    }
  }
  return links;
}

export const ONTOLOGY_MD_ANCHOR_RE = /\s*<!--\s*id\s*:\s*([a-z0-9_-]{4,40})\s*-->/i;

export function extractAnchorId(text: string): string | undefined {
  const m = ONTOLOGY_MD_ANCHOR_RE.exec(String(text || ''));
  return m ? m[1].trim() : undefined;
}

export function stripAnchorComment(text: string): string {
  return String(text || '').replace(/\s*<!--\s*id\s*:\s*[a-z0-9_-]{4,40}\s*-->/gi, '').trim();
}

export function generateOntologyAnchorId(kind: 'rule' | 'entity' | 'concept'): string {
  const prefix = kind === 'rule' ? 'r' : kind === 'entity' ? 'e' : 'c';
  return `${prefix}_${randomBytes(4).toString('hex')}`;
}

function stripSourceTags(text: string): string {
  return text.replace(/\s*\[S\d+\]/g, '').trim();
}

function unquoteYaml(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
    || (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\(.)/g, (_, ch: string) => (
        ch === 'n' ? '\n' : ch === '"' ? '"' : ch === '\\' ? '\\' : `\\${ch}`
      ))
      : inner.replace(/''/g, "'");
  }
  return trimmed;
}

function quoteYaml(value: string): string {
  const clean = String(value ?? '').replace(/\r?\n/g, ' ').trim();
  if (!clean) return '""';
  if (/[:#[\]{}&*!|>'"%@`]|^\s|\s$|^(true|false|null|~|\d+(\.\d+)?)$/i.test(clean)) {
    return `"${clean.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
  }
  return clean;
}

export function splitFrontmatter(markdown: string): { frontmatter: string; body: string; hasFrontmatter: boolean } {
  const normalized = String(markdown ?? '').replace(/\r\n/g, '\n');
  if (!normalized.startsWith('---\n') && normalized !== '---') {
    return { frontmatter: '', body: normalized, hasFrontmatter: false };
  }
  const endIdx = normalized.indexOf('\n---', 3);
  if (endIdx < 0) {
    return { frontmatter: '', body: normalized, hasFrontmatter: false };
  }
  const afterFence = endIdx + 4;
  const rest = normalized.slice(afterFence).replace(/^\n+/, '');
  return {
    frontmatter: normalized.slice(4, endIdx),
    body: rest,
    hasFrontmatter: true,
  };
}

export function parseFrontmatter(frontmatter: string, fallbackId = 'personal'): OntologyMdMeta {
  const now = new Date().toISOString();
  const meta: OntologyMdMeta = {
    id: fallbackId,
    title: fallbackId === 'personal' ? '个人本体' : fallbackId,
    description: '',
    scope: 'personal',
    access: 'task',
    status: 'active',
    version: 1,
    createdAt: now,
    updatedAt: now,
    links: [],
  };
  if (!frontmatter.trim()) return meta;

  const lines = frontmatter.split('\n');
  let inLinks = false;
  let currentLink: Partial<OntologyMdLink> | null = null;
  const flushLink = () => {
    if (currentLink?.target) {
      meta.links.push({
        target: currentLink.target,
        relation: currentLink.relation || '关联',
      });
    }
    currentLink = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inLinks && /^\s+-\s+/.test(rawLine)) {
      flushLink();
      const rest = rawLine.replace(/^\s+-\s+/, '').trim();
      const colonIdx = rest.indexOf(':');
      if (colonIdx > 0) {
        const k = rest.slice(0, colonIdx).trim();
        const v = unquoteYaml(rest.slice(colonIdx + 1));
        currentLink = { [k]: v };
      } else if (rest) {
        currentLink = { target: unquoteYaml(rest) };
      }
      continue;
    }
    if (inLinks && /^\s{2,}[a-zA-Z_][\w-]*\s*:/.test(rawLine) && currentLink) {
      const colonIdx = trimmed.indexOf(':');
      const k = trimmed.slice(0, colonIdx).trim();
      const v = unquoteYaml(trimmed.slice(colonIdx + 1));
      if (k === 'target') currentLink.target = v;
      else if (k === 'relation') currentLink.relation = v;
      continue;
    }

    if (!/^\s/.test(rawLine)) {
      flushLink();
      inLinks = false;
      const colonIdx = trimmed.indexOf(':');
      if (colonIdx < 0) continue;
      const key = trimmed.slice(0, colonIdx).trim();
      const val = trimmed.slice(colonIdx + 1).trim();
      if (key === 'links') {
        inLinks = true;
        continue;
      }
      const unquoted = unquoteYaml(val);
      if (key === 'id' && unquoted) meta.id = unquoted;
      else if (key === 'title' && unquoted) meta.title = unquoted;
      else if (key === 'description') meta.description = unquoted;
      else if (key === 'scope' && (unquoted === 'personal' || unquoted === 'project' || unquoted === 'workspace')) {
        meta.scope = unquoted;
      } else if (key === 'scope_id' || key === 'scopeId') {
        if (unquoted) meta.scopeId = unquoted;
      } else if (key === 'access' && (unquoted === 'task' || unquoted === 'owner_only')) {
        meta.access = unquoted;
      } else if (key === 'status' && (unquoted === 'active' || unquoted === 'archived')) {
        meta.status = unquoted;
      } else if (key === 'version') {
        const num = Number(unquoted);
        if (Number.isInteger(num) && num >= 1) meta.version = num;
      } else if (key === 'created_at' || key === 'createdAt') {
        if (unquoted) meta.createdAt = unquoted;
      } else if (key === 'updated_at' || key === 'updatedAt') {
        if (unquoted) meta.updatedAt = unquoted;
      }
    }
  }
  flushLink();
  return meta;
}

export function serializeFrontmatter(meta: OntologyMdMeta): string {
  const lines = [
    '---',
    `id: ${quoteYaml(meta.id)}`,
    `title: ${quoteYaml(meta.title)}`,
    `description: ${quoteYaml(meta.description)}`,
    `scope: ${meta.scope}`,
  ];
  if (meta.scopeId) lines.push(`scope_id: ${quoteYaml(meta.scopeId)}`);
  lines.push(
    `access: ${meta.access}`,
    `status: ${meta.status}`,
    `version: ${Math.max(1, Math.floor(meta.version || 1))}`,
    `created_at: ${quoteYaml(meta.createdAt)}`,
    `updated_at: ${quoteYaml(meta.updatedAt)}`,
  );
  if (meta.links.length) {
    lines.push('links:');
    for (const link of meta.links) {
      lines.push(`  - target: ${quoteYaml(link.target)}`);
      lines.push(`    relation: ${quoteYaml(link.relation || '关联')}`);
    }
  }
  lines.push('---');
  return lines.join('\n');
}

interface TopSectionSlice {
  heading: string;
  key: SectionKey | null;
  startLine: number;
  endLine: number; // exclusive
  lines: string[];
}

type CodeFenceChar = '`' | '~';

function updateFenceState(line: string, openFence: CodeFenceChar | null): CodeFenceChar | null {
  if (!openFence) {
    const open = /^\s*(`{3,}|~{3,})/.exec(line);
    return open ? (open[1][0] as CodeFenceChar) : null;
  }
  const closeRe = openFence === '`' ? /^\s*`{3,}\s*$/ : /^\s*~{3,}\s*$/;
  return closeRe.test(line) ? null : openFence;
}

function sliceTopSections(body: string): { preambleLines: string[]; sections: TopSectionSlice[] } {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const sections: TopSectionSlice[] = [];
  let openFence: CodeFenceChar | null = null;
  let preambleEnd = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const nextFence = updateFenceState(line, openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      continue;
    }
    const h2 = /^##\s+(.+?)\s*$/.exec(line);
    if (h2) {
      if (!sections.length) preambleEnd = i;
      else sections[sections.length - 1].endLine = i;
      sections.push({
        heading: h2[1].trim(),
        key: classifySectionHeading(h2[1]),
        startLine: i,
        endLine: lines.length,
        lines: [],
      });
    }
  }
  for (const sec of sections) {
    sec.lines = lines.slice(sec.startLine + 1, sec.endLine);
  }
  return {
    preambleLines: lines.slice(0, preambleEnd),
    sections,
  };
}

function parseConceptsSection(lines: string[]): OntologyMdConcept[] {
  const concepts: OntologyMdConcept[] = [];
  let openFence: CodeFenceChar | null = null;
  for (const rawLine of lines) {
    const nextFence = updateFenceState(rawLine, openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      continue;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith('>')) continue;
    if (line.startsWith('|')) {
      const cells = line.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length < 2) continue;
      if (cells.every((c) => /^[-:\s]+$/.test(c))) continue;
      const anchorId = extractAnchorId(cells[0]);
      const name = stripAnchorComment(cells[0]);
      if (/^(概念|名称|concept|name)$/i.test(name)) continue;
      if (!name) continue;
      concepts.push({
        ...(anchorId ? { anchorId } : {}),
        name,
        description: cells[1] || '',
        boundary: cells[2] || '',
      });
      continue;
    }
    const bullet = /^[-*]\s+\*\*(.+?)\*\*\s*[：:]\s*(.+)$/.exec(line);
    if (bullet) {
      const anchorId = extractAnchorId(bullet[1]);
      concepts.push({
        ...(anchorId ? { anchorId } : {}),
        name: stripAnchorComment(bullet[1]),
        description: bullet[2].trim(),
        boundary: '',
      });
    }
  }
  return concepts;
}

function parseStatusSuffix(text: string): { clean: string; status?: string } {
  const m = /\s*·\s*(?:状态|status)\s*[：:]\s*([^\s·[\]]+)\s*$/i.exec(text);
  if (!m) return { clean: text.trim() };
  return {
    clean: text.slice(0, m.index).trim(),
    status: m[1].trim(),
  };
}

function parseEntitiesSection(lines: string[]): OntologyMdEntity[] {
  const entities: OntologyMdEntity[] = [];
  let current: OntologyMdEntity | null = null;
  const summaryLines: string[] = [];

  const flush = () => {
    if (!current) return;
    current.summary = summaryLines.join('\n').trim();
    entities.push(current);
    current = null;
    summaryLines.length = 0;
  };

  let openFence: CodeFenceChar | null = null;
  for (const rawLine of lines) {
    const nextFence = updateFenceState(rawLine, openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      if (current) summaryLines.push(rawLine);
      continue;
    }
    const line = rawLine.trim();
    const h3 = /^###\s+(.+?)\s*$/.exec(line);
    if (h3) {
      flush();
      const rawHeading = h3[1].trim();
      const anchorId = extractAnchorId(rawHeading);
      const heading = stripAnchorComment(rawHeading);
      const sources = extractSourceTags(heading);
      const withoutSources = stripSourceTags(heading);
      const typeMatch = /`([^`]+)`\s*$/.exec(withoutSources);
      const entityType = typeMatch ? typeMatch[1].trim() : '';
      const nameRaw = (typeMatch ? withoutSources.slice(0, typeMatch.index) : withoutSources).trim();
      const wikiMatch = /^\[\[([^\]]+)\]\]$/.exec(nameRaw);
      const name = (wikiMatch ? wikiMatch[1] : nameRaw).trim();
      if (!name) continue;
      current = {
        ...(anchorId ? { anchorId } : {}),
        name,
        entityType,
        summary: '',
        relations: [],
        facts: [],
        sources,
      };
      continue;
    }

    if (!current) {
      // Support human-readable Markdown tables in entity/identity/role/plan sections
      // (e.g. `| 维度 | 当前内容 | 边界与说明 |` or `| 记录 | 起始表示 | 限定 |`).
      if (line.startsWith('|')) {
        const cells = splitMarkdownTableCells(line);
        if (cells.length >= 2 && !cells.every((c) => /^[-:\s]+$/.test(c))) {
          const anchorId = extractAnchorId(cells[0]);
          const firstCol = stripInlineEmphasis(stripSourceTags(stripAnchorComment(cells[0])));
          if (
            firstCol
            && !/^(维度|记录|领域|层级|实体|名称|主题|盒子|entity|name|dimension|record|level|domain)$/i.test(firstCol)
          ) {
            const valRaw = cells[1] || '';
            const noteRaw = cells[2] || '';
            const combined = cells.join(' ');
            const sources = extractSourceTags(combined);
            const summary = [stripSourceTags(valRaw), stripSourceTags(noteRaw)].filter(Boolean).join(' · ');
            const relations: OntologyMdRelation[] = [];
            for (const rawLink of extractWikiLinks(combined)) {
              const { target, targetKind } = classifyWikiTarget(rawLink);
              relations.push({
                predicate: targetKind === 'skill' ? '关联技能' : '关联',
                target,
                targetKind,
                sources,
              });
            }
            entities.push({
              ...(anchorId ? { anchorId } : {}),
              name: firstCol.replace(/^\[\[|\]\]$/g, '').trim(),
              entityType: '',
              summary,
              relations,
              facts: valRaw ? [{ key: firstCol, value: stripSourceTags(valRaw), sources }] : [],
              sources,
            });
          }
        }
        continue;
      }

      // Also support flat bullet facts without a `###` entity heading:
      // `- **Subject** · Predicate：Value`
      const flatFact = /^[-*]\s+\*\*(.+?)\*\*\s*·\s*(.+?)\s*[：:]\s*(.+)$/.exec(line);
      if (flatFact) {
        const subjectName = flatFact[1].replace(/^\[\[|\]\]$/g, '').trim();
        let targetEntity = entities.find((e) => e.name === subjectName);
        if (!targetEntity) {
          targetEntity = { name: subjectName, entityType: '', summary: '', relations: [], facts: [], sources: [] };
          entities.push(targetEntity);
        }
        const sources = extractSourceTags(flatFact[3]);
        const { clean, status } = parseStatusSuffix(stripSourceTags(flatFact[3]));
        targetEntity.facts.push({ key: flatFact[2].trim(), value: clean, ...(status ? { status } : {}), sources });
      }
      continue;
    }

    if (!line || line.startsWith('>')) continue;

    // Relation bullet: `- **predicate** → [[Target]] · 状态：当前 [S1]`
    const relMatch = /^[-*]\s+\*\*(.+?)\*\*\s*(?:→|->)\s*\[\[([^\]]+)\]\](.*)$/.exec(line);
    if (relMatch) {
      const predicate = relMatch[1].trim();
      const { target, targetKind } = classifyWikiTarget(relMatch[2]);
      const rest = relMatch[3] || '';
      const sources = extractSourceTags(rest);
      const { clean, status } = parseStatusSuffix(stripSourceTags(rest));
      const note = clean.replace(/^·\s*/, '').trim();
      current.relations.push({
        predicate,
        target,
        targetKind,
        ...(status ? { status } : {}),
        ...(note ? { note } : {}),
        sources,
      });
      continue;
    }

    // Fact bullet: `- **key** · value · 状态：当前 [S1]` or `- **key**：value [S1]`
    const factMatch = /^[-*]\s+\*\*(.+?)\*\*\s*(?:·|[：:])\s*(.+)$/.exec(line);
    if (factMatch) {
      const key = factMatch[1].trim();
      const rawVal = factMatch[2].trim();
      const sources = extractSourceTags(rawVal);
      const { clean, status } = parseStatusSuffix(stripSourceTags(rawVal));
      current.facts.push({
        key,
        value: clean,
        ...(status ? { status } : {}),
        sources,
      });
      continue;
    }

    if (!line.startsWith('-') && !line.startsWith('*')) {
      summaryLines.push(line);
    }
  }
  flush();
  return entities;
}

interface ParsedRuleTableRow {
  anchorId?: string;
  c0: string;
  title: string;
  condition: string;
  body: string;
  cells: string[];
}

function parseRuleTableRow(trimmed: string): ParsedRuleTableRow | null {
  if (!trimmed.startsWith('|')) return null;
  const cells = splitMarkdownTableCells(trimmed);
  if (cells.length < 2 || cells.every((c) => /^[-:\s]+$/.test(c))) return null;
  const anchorId = extractAnchorId(cells[0]);
  const c0 = stripInlineEmphasis(stripSourceTags(stripAnchorComment(cells[0])));
  const isHeader = /^(id|编号|类别|适用|场景|规则|种类|r-?box|category|scope|rule|title)/i.test(c0)
    && /^(规则|内容|效果|适用|种类|范围|状态|rule|effect|content|scope|status)/i.test(stripInlineEmphasis(cells[1] || ''));
  if (isHeader || !c0) return null;
  let title = c0;
  let condition = '';
  let body = stripSourceTags(cells[1] || '');
  // 4-column R-box table: | R01 | 种类 / 范围 | 规则效果 | 状态 |
  if (cells.length >= 4 && /^R\d+$/i.test(c0)) {
    const scopeCol = stripInlineEmphasis(stripSourceTags(cells[1] || ''));
    title = scopeCol ? `${c0} · ${scopeCol}` : c0;
    condition = scopeCol;
    body = stripSourceTags(cells[2] || '');
  } else if (/[·/｜|]/.test(c0)) {
    const parts = c0.split(/\s*[·]\s*/);
    if (parts.length >= 2) {
      title = parts[0].trim();
      condition = parts.slice(1).join(' · ').trim();
    }
  }
  if (!body) return null;
  return { ...(anchorId ? { anchorId } : {}), c0, title, condition, body, cells };
}

function parseRulesSection(
  lines: string[],
  origin: 'rules' | 'legacy_standing' | 'legacy_ondemand',
): OntologyMdRule[] {
  const rules: OntologyMdRule[] = [];
  let currentTitle = '';
  let currentAnchorId: string | undefined;
  let bodyLines: string[] = [];
  let conditionLines: string[] = [];
  let exceptionLines: string[] = [];

  const flush = () => {
    if (!currentTitle) return;
    const rawBody = bodyLines.join('\n').trim();
    const rawCondition = conditionLines.join(' ').trim();
    const rawException = exceptionLines.join(' ').trim();
    const cleanCondition = stripSourceTags(rawCondition);
    const combinedText = `${currentTitle}\n${rawCondition}\n${rawBody}\n${rawException}`;
    const unconditional = cleanCondition
      ? isUnconditionalRuleCondition(cleanCondition)
      : origin !== 'legacy_ondemand';
    rules.push({
      ...(currentAnchorId ? { anchorId: currentAnchorId } : {}),
      title: stripSourceTags(currentTitle),
      body: stripSourceTags(rawBody),
      condition: cleanCondition,
      exception: stripSourceTags(rawException),
      unconditional,
      links: extractWikiLinks(combinedText),
      sources: extractSourceTags(combinedText),
    });
    currentTitle = '';
    currentAnchorId = undefined;
    bodyLines = [];
    conditionLines = [];
    exceptionLines = [];
  };

  let openFence: CodeFenceChar | null = null;
  for (const rawLine of lines) {
    const nextFence = updateFenceState(rawLine, openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      if (currentTitle) bodyLines.push(rawLine);
      continue;
    }
    const trimmed = rawLine.trim();
    const h3 = /^###\s+(.+?)\s*$/.exec(trimmed);
    if (h3) {
      flush();
      currentAnchorId = extractAnchorId(h3[1]);
      currentTitle = stripAnchorComment(h3[1]);
      continue;
    }
    // Support human-readable Markdown table rules in R-box / rule catalog sections
    // (e.g. `| 类别与适用场景 | 规则内容与例外 | 状态 |` or `| ID | 种类 / 范围 | 规则效果 | 状态 |`).
    if (!currentTitle && trimmed.startsWith('|')) {
      const tableRule = parseRuleTableRow(trimmed);
      if (tableRule) {
        const combined = tableRule.cells.join(' ');
        const unconditional = tableRule.condition
          ? isUnconditionalRuleCondition(tableRule.condition)
          : origin !== 'legacy_ondemand';
        rules.push({
          ...(tableRule.anchorId ? { anchorId: tableRule.anchorId } : {}),
          title: tableRule.title,
          body: tableRule.body,
          condition: tableRule.condition,
          exception: '',
          unconditional,
          links: extractWikiLinks(combined),
          sources: extractSourceTags(combined),
        });
      }
      continue;
    }
    if (!currentTitle) continue;
    const cond = /^(?:>\s*|[-*]\s+(?:\*\*)?|\*\*)(?:适用条件|适用范围|适用场景|适用|condition|when|applies\s+when)(?:\*\*)?\s*[：:]\s*(?:\*\*)?\s*(.+)$/i.exec(trimmed);
    if (cond) {
      conditionLines.push(cond[1].trim());
      continue;
    }
    const exc = /^(?:>\s*|[-*]\s+(?:\*\*)?|\*\*)(?:例外|exception)(?:\*\*)?\s*[：:]\s*(?:\*\*)?\s*(.+)$/i.exec(trimmed);
    if (exc) {
      exceptionLines.push(exc[1].trim());
      continue;
    }
    bodyLines.push(rawLine);
  }
  flush();
  return rules;
}

function parseIssuesSection(lines: string[]): OntologyMdIssue[] {
  const issues: OntologyMdIssue[] = [];
  for (const rawLine of lines) {
    const m = /^[-*]\s+\[([ xX])\]\s+(.+)$/.exec(rawLine.trim());
    if (!m) continue;
    const sources = extractSourceTags(m[2]);
    issues.push({
      resolved: m[1].toLowerCase() === 'x',
      text: stripSourceTags(m[2]),
      sources,
    });
  }
  return issues;
}

function parseSourcesSection(lines: string[]): OntologyMdSource[] {
  const sources: OntologyMdSource[] = [];
  for (const rawLine of lines) {
    const m = /^[-*]\s+\*\*\[(S\d+)\]\*\*\s*(.+)$/.exec(rawLine.trim())
      || /^[-*]\s+\[(S\d+)\]\s*(.+)$/.exec(rawLine.trim());
    if (!m) continue;
    sources.push({
      tag: m[1],
      label: m[2].trim(),
    });
  }
  return sources;
}

export function parseOntologyMd(markdown: string, fallbackId = 'personal'): ParsedOntologyMd {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const { sections } = sliceTopSections(body);

  let concepts: OntologyMdConcept[] = [];
  let entities: OntologyMdEntity[] = [];
  let rules: OntologyMdRule[] = [];
  let openIssues: OntologyMdIssue[] = [];
  let sources: OntologyMdSource[] = [];

  for (const sec of sections) {
    if (sec.key === 'concepts') concepts = concepts.concat(parseConceptsSection(sec.lines));
    else if (sec.key === 'entities') entities = entities.concat(parseEntitiesSection(sec.lines));
    else if (sec.key === 'rules' || sec.key === 'legacy_standing' || sec.key === 'legacy_ondemand') {
      rules = rules.concat(parseRulesSection(sec.lines, sec.key));
    } else if (sec.key === 'issues') openIssues = openIssues.concat(parseIssuesSection(sec.lines));
    else if (sec.key === 'sources') sources = sources.concat(parseSourcesSection(sec.lines));
  }

  // Unified graph edges from frontmatter links, entity relations, and wikilinks in rules.
  const edges: OntologyMdEdge[] = [];
  const edgeKeys = new Set<string>();
  const pushEdge = (edge: OntologyMdEdge) => {
    const key = `${edge.sourceKind}:${edge.source}|${edge.predicate}|${edge.targetKind}:${edge.target}`;
    if (edgeKeys.has(key)) return;
    edgeKeys.add(key);
    edges.push(edge);
  };

  for (const link of meta.links) {
    const { target, targetKind } = classifyWikiTarget(link.target);
    pushEdge({
      source: meta.title || meta.id,
      sourceKind: 'ontology',
      predicate: link.relation || '关联',
      target,
      targetKind,
    });
  }
  for (const entity of entities) {
    for (const rel of entity.relations) {
      pushEdge({
        source: entity.name,
        sourceKind: 'entity',
        predicate: rel.predicate,
        target: rel.target,
        targetKind: rel.targetKind,
        ...(rel.status ? { status: rel.status } : {}),
      });
    }
  }
  for (const rule of rules) {
    for (const rawLink of rule.links) {
      const { target, targetKind } = classifyWikiTarget(rawLink);
      pushEdge({
        source: rule.title,
        sourceKind: 'rule',
        predicate: targetKind === 'skill' ? '关联技能' : '约束/涉及',
        target,
        targetKind,
      });
    }
  }

  return {
    meta,
    concepts,
    entities,
    rules,
    openIssues,
    sources,
    edges,
    body,
  };
}

export const ONTOLOGY_MD_SOFT_MAX_RULES = 50;
export const ONTOLOGY_MD_SOFT_MAX_CHARS = 24_000;

export interface OntologyMdVolumeAssessment {
  overRules: boolean;
  overChars: boolean;
  ruleCount: number;
  charCount: number;
  warningReasons: string[];
}

export function assessOntologyMdVolume(
  parsed: Pick<ParsedOntologyMd, 'rules'>,
  rawLength: number,
): OntologyMdVolumeAssessment {
  const ruleCount = Array.isArray(parsed?.rules) ? parsed.rules.length : 0;
  const charCount = Number.isFinite(rawLength) ? Math.max(0, Math.trunc(rawLength)) : 0;
  const overRules = ruleCount > ONTOLOGY_MD_SOFT_MAX_RULES;
  const overChars = charCount > ONTOLOGY_MD_SOFT_MAX_CHARS;
  const warningReasons: string[] = [];
  if (overRules) {
    warningReasons.push(`规则数（${ruleCount} 条）超过建议上限 ${ONTOLOGY_MD_SOFT_MAX_RULES} 条，建议归并重复条文或按项目/工作区拆分本体。`);
  }
  if (overChars) {
    warningReasons.push(`文档体积（${charCount} 字符）超过建议上限 ${ONTOLOGY_MD_SOFT_MAX_CHARS} 字符，建议归档过时条文或拆分本体。`);
  }
  return { overRules, overChars, ruleCount, charCount, warningReasons };
}

export function summarizeOntologyMd(parsed: ParsedOntologyMd): OntologyMdSummary {
  const relationCount = parsed.entities.reduce((n, e) => n + e.relations.length, 0);
  const factCount = parsed.entities.reduce((n, e) => n + e.facts.length, 0);
  return {
    id: parsed.meta.id,
    title: parsed.meta.title,
    description: parsed.meta.description,
    scope: parsed.meta.scope,
    ...(parsed.meta.scopeId ? { scopeId: parsed.meta.scopeId } : {}),
    access: parsed.meta.access,
    status: parsed.meta.status,
    version: parsed.meta.version,
    createdAt: parsed.meta.createdAt,
    updatedAt: parsed.meta.updatedAt,
    // Any of the three sources can hold an ontology reference. Do not try to
    // resolve ids, aliases, anchors or target kinds in a summary.
    mayHaveReferences: parsed.meta.links.length > 0 || relationCount > 0
      || parsed.rules.some(rule => rule.links.length > 0),
    counts: {
      concepts: parsed.concepts.length,
      entities: parsed.entities.length,
      relations: relationCount,
      facts: factCount,
      rules: parsed.rules.length,
      openIssues: parsed.openIssues.filter((i) => !i.resolved).length,
      sources: parsed.sources.length,
    },
  };
}

export function formatRuleMarkdown(rule: {
  anchorId?: string;
  title: string;
  body: string;
  condition?: string;
  exception?: string;
  sources?: string[];
}): string {
  const sourceSuffix = rule.sources?.length ? ` ${rule.sources.map((s) => `[${s}]`).join(' ')}` : '';
  const anchorSuffix = rule.anchorId?.trim() ? ` <!-- id: ${rule.anchorId.trim()} -->` : '';
  const lines = [`### ${stripAnchorComment(rule.title)}${anchorSuffix}`];
  const body = String(rule.body || '').trim();
  if (body) lines.push(`${body}${sourceSuffix}`);
  else if (sourceSuffix) lines.push(sourceSuffix.trim());
  const cond = String(rule.condition || '').trim();
  const exc = String(rule.exception || '').trim();
  if (cond || exc) {
    if (body || sourceSuffix) lines.push('');
    if (cond) lines.push(`- **适用**：${cond}`);
    if (exc) lines.push(`- **例外**：${exc}`);
  }
  return lines.join('\n');
}

export function formatEntityMarkdown(entity: {
  anchorId?: string;
  name: string;
  entityType?: string;
  summary?: string;
  relations?: Array<{ predicate: string; target: string; targetKind?: 'entity' | 'ontology' | 'skill'; status?: string; note?: string; sources?: string[] }>;
  facts?: Array<{ key: string; value: string; status?: string; sources?: string[] }>;
}): string {
  const typeTag = entity.entityType?.trim() ? ` \`${entity.entityType.trim()}\`` : '';
  const anchorSuffix = entity.anchorId?.trim() ? ` <!-- id: ${entity.anchorId.trim()} -->` : '';
  const lines = [`### [[${stripAnchorComment(entity.name)}]]${typeTag}${anchorSuffix}`];
  if (entity.summary?.trim()) lines.push(entity.summary.trim());
  for (const rel of entity.relations || []) {
    const prefix = rel.targetKind === 'skill' ? 'skill:' : rel.targetKind === 'ontology' ? 'ontology:' : '';
    const parts = [`- **${rel.predicate.trim()}** → [[${prefix}${rel.target.trim()}]]`];
    if (rel.note?.trim()) parts.push(`· ${rel.note.trim()}`);
    if (rel.status?.trim()) parts.push(`· 状态：${rel.status.trim()}`);
    if (rel.sources?.length) parts.push(rel.sources.map((s) => `[${s}]`).join(' '));
    lines.push(parts.join(' '));
  }
  for (const fact of entity.facts || []) {
    const parts = [`- **${fact.key.trim()}** · ${fact.value.trim()}`];
    if (fact.status?.trim()) parts.push(`· 状态：${fact.status.trim()}`);
    if (fact.sources?.length) parts.push(fact.sources.map((s) => `[${s}]`).join(' '));
    lines.push(parts.join(' '));
  }
  return lines.join('\n');
}

export function serializeOntologyMd(input: {
  meta: OntologyMdMeta;
  concepts?: OntologyMdConcept[];
  entities?: OntologyMdEntity[];
  rules?: Array<{ anchorId?: string; title: string; body: string; condition?: string; exception?: string; sources?: string[] }>;
  openIssues?: OntologyMdIssue[];
  sources?: OntologyMdSource[];
}): string {
  const out: string[] = [serializeFrontmatter(input.meta), ''];

  if (input.concepts?.length) {
    out.push(`## ${SECTION_HEADINGS.concepts}`, '');
    out.push('| 概念 | 说明 | 边界提醒 |');
    out.push('|---|---|---|');
    for (const c of input.concepts) {
      const escCell = (s: string) => String(s || '').replace(/\|/g, '｜').replace(/\r?\n/g, ' ').trim();
      const nameCell = c.anchorId?.trim()
        ? `${escCell(stripAnchorComment(c.name))} <!-- id: ${c.anchorId.trim()} -->`
        : escCell(c.name);
      out.push(`| ${nameCell} | ${escCell(c.description)} | ${escCell(c.boundary)} |`);
    }
    out.push('');
  }

  if (input.entities?.length) {
    out.push(`## ${SECTION_HEADINGS.entities}`, '');
    for (const entity of input.entities) {
      out.push(formatEntityMarkdown(entity), '');
    }
  }

  if (input.rules?.length) {
    out.push(`## ${SECTION_HEADINGS.rules}`, '');
    for (const rule of input.rules) {
      out.push(formatRuleMarkdown(rule), '');
    }
  }

  if (input.openIssues?.length) {
    out.push(`## ${SECTION_HEADINGS.issues}`, '');
    for (const issue of input.openIssues) {
      const mark = issue.resolved ? 'x' : ' ';
      const src = issue.sources?.length ? ` ${issue.sources.map((s) => `[${s}]`).join(' ')}` : '';
      out.push(`- [${mark}] ${issue.text.trim()}${src}`);
    }
    out.push('');
  }

  if (input.sources?.length) {
    out.push(`## ${SECTION_HEADINGS.sources}`, '');
    for (const src of input.sources) {
      out.push(`- **[${src.tag}]** ${src.label.trim()}`);
    }
    out.push('');
  }

  return `${out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
}

export function createDefaultOntologyMdTemplate(meta: OntologyMdMeta): string {
  return serializeOntologyMd({
    meta,
    concepts: [
      { name: '对象 / 实体', description: '这个领域里的核心人、项目或事物', boundary: '角色与状态会变化，但主体身份保持稳定' },
      { name: '规则 / 约束', description: '希望 AI 稳定遵守的判断口径与边界', boundary: '具体多步执行流程留在 SKILL，本体只管原则' },
    ],
    entities: [],
    rules: [],
    openIssues: [],
    sources: [],
  });
}

/* ────────────────── Round-trip-safe Markdown Mutators ────────────────── */

export function updateMetaInMarkdown(markdown: string, patch: Partial<OntologyMdMeta>, fallbackId?: string): string {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const current = parseFrontmatter(frontmatter, fallbackId || 'personal');
  const canonicalId = String(patch.id || fallbackId || current.id || 'personal').trim();
  const nextScope = patch.scope ?? current.scope;
  const next: OntologyMdMeta = {
    ...current,
    ...patch,
    id: canonicalId,
    ...(nextScope === 'personal' ? { scopeId: undefined } : {}),
    links: patch.links ?? current.links,
  };
  const cleanBody = body.replace(/^\n+/, '');
  return `${serializeFrontmatter(next)}\n\n${cleanBody}${cleanBody.endsWith('\n') ? '' : '\n'}`;
}

function normalizeH3LookupName(raw: string): string {
  return stripSourceTags(stripAnchorComment(raw))
    .replace(/`[^`]+`\s*$/, '')
    .trim()
    .replace(/^\[\[|\]\]$/g, '')
    .trim();
}

function findH3BlockBounds(lines: string[], start: number, end: number, targetTitle: string): { from: number; to: number } | null {
  const rawNeedle = String(targetTitle || '').trim();
  const needle = normalizeH3LookupName(targetTitle);
  const needleExact = stripSourceTags(stripAnchorComment(targetTitle)).trim();
  let openFence: CodeFenceChar | null = null;
  for (let i = start; i < end; i++) {
    const nextFence = updateFenceState(lines[i], openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      continue;
    }
    const m = /^###\s+(.+?)\s*$/.exec(lines[i].trim());
    if (!m) continue;
    const anchorMatch = extractAnchorId(m[1]);
    const headingClean = normalizeH3LookupName(m[1]);
    const headingExact = stripSourceTags(stripAnchorComment(m[1])).trim();
    if ((anchorMatch && anchorMatch === rawNeedle) || headingClean === needle || headingExact === needleExact) {
      let to = end;
      let innerFence: CodeFenceChar | null = null;
      for (let j = i + 1; j < end; j++) {
        const nextInnerFence = updateFenceState(lines[j], innerFence);
        if (innerFence !== null || nextInnerFence !== null) {
          innerFence = nextInnerFence;
          continue;
        }
        if (/^###\s+/.test(lines[j].trim())) {
          to = j;
          break;
        }
      }
      return { from: i, to };
    }
  }
  return null;
}

function findRuleTableRowIndex(lines: string[], start: number, end: number, targetTitle: string): number {
  const rawNeedle = String(targetTitle || '').trim();
  const needleLower = normalizeH3LookupName(targetTitle).toLowerCase();
  const needleExactLower = stripSourceTags(stripAnchorComment(targetTitle)).trim().toLowerCase();
  let openFence: CodeFenceChar | null = null;
  for (let i = start; i < end; i++) {
    const nextFence = updateFenceState(lines[i], openFence);
    if (openFence !== null || nextFence !== null) {
      openFence = nextFence;
      continue;
    }
    const trimmed = lines[i].trim();
    if (/^###\s+/.test(trimmed)) break;
    const row = parseRuleTableRow(trimmed);
    if (!row) continue;
    const titleNorm = normalizeH3LookupName(row.title).toLowerCase();
    const c0Norm = normalizeH3LookupName(row.c0).toLowerCase();
    if (
      (row.anchorId && row.anchorId === rawNeedle)
      || titleNorm === needleLower
      || titleNorm === needleExactLower
      || c0Norm === needleLower
      || c0Norm === needleExactLower
    ) {
      return i;
    }
  }
  return -1;
}

function ensureSectionAndInsertBlock(body: string, sectionKey: SectionKey, blockText: string): string {
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const { sections } = sliceTopSections(body);
  const existing = sections.find((s) => s.key === sectionKey);
  if (existing) {
    let insertAt = existing.endLine;
    while (insertAt > existing.startLine + 1 && !lines[insertAt - 1].trim()) insertAt--;
    lines.splice(insertAt, 0, '', ...blockText.split('\n'));
    return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
  }
  const heading = `## ${SECTION_HEADINGS[sectionKey]}`;
  const trimmed = body.trimEnd();
  return `${trimmed ? `${trimmed}\n\n` : ''}${heading}\n\n${blockText}\n`;
}

function isRuleSectionKey(key: SectionKey): boolean {
  return key === 'rules' || key === 'legacy_standing' || key === 'legacy_ondemand';
}

export function removeRuleInMarkdown(markdown: string, ruleTitle: string, fallbackId = 'personal'): { markdown: string; removedBlock: string | null } {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const { sections } = sliceTopSections(body);

  for (const sec of sections) {
    if (!isRuleSectionKey(sec.key)) continue;
    const bounds = findH3BlockBounds(lines, sec.startLine + 1, sec.endLine, ruleTitle);
    if (!bounds) continue;
    const removedLines = lines.slice(bounds.from, bounds.to);
    lines.splice(bounds.from, bounds.to - bounds.from);
    const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
    return {
      markdown: `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`,
      removedBlock: removedLines.join('\n').trim(),
    };
  }
  for (const sec of sections) {
    if (!isRuleSectionKey(sec.key)) continue;
    const rowIndex = findRuleTableRowIndex(lines, sec.startLine + 1, sec.endLine, ruleTitle);
    if (rowIndex < 0) continue;
    const [removedLine] = lines.splice(rowIndex, 1);
    const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
    return {
      markdown: `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`,
      removedBlock: removedLine.trim(),
    };
  }
  return { markdown, removedBlock: null };
}

export function upsertRuleInMarkdown(
  markdown: string,
  input: { anchorId?: string; title: string; body: string; condition?: string; exception?: string; previousTitle?: string; sources?: string[] },
  fallbackId = 'personal',
): string {
  const lookupTitle = (input.previousTitle || input.title).trim();
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const { sections } = sliceTopSections(body);

  // Replace in-place when updating an existing rule to preserve reading order and anchor ID.
  for (const sec of sections) {
    if (!isRuleSectionKey(sec.key)) continue;
    const bounds = findH3BlockBounds(lines, sec.startLine + 1, sec.endLine, lookupTitle);
    if (!bounds) continue;
    const existingAnchor = extractAnchorId(lines[bounds.from]);
    const block = formatRuleMarkdown({ ...input, anchorId: input.anchorId || existingAnchor });
    lines.splice(bounds.from, bounds.to - bounds.from, ...block.split('\n'), '');
    const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
    return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
  }

  const block = formatRuleMarkdown({ ...input, anchorId: input.anchorId || generateOntologyAnchorId('rule') });
  const nextBody = ensureSectionAndInsertBlock(body, 'rules', block);
  return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
}

export function upsertEntityInMarkdown(
  markdown: string,
  input: {
    anchorId?: string;
    name: string;
    entityType?: string;
    summary?: string;
    relations?: Array<{ predicate: string; target: string; targetKind?: 'entity' | 'ontology' | 'skill'; status?: string; note?: string; sources?: string[] }>;
    facts?: Array<{ key: string; value: string; status?: string; sources?: string[] }>;
    previousName?: string;
  },
  fallbackId = 'personal',
): string {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const { sections } = sliceTopSections(body);
  const lookupName = (input.previousName || input.name).trim();

  for (const sec of sections) {
    if (sec.key !== 'entities') continue;
    const bounds = findH3BlockBounds(lines, sec.startLine + 1, sec.endLine, lookupName);
    if (bounds) {
      const existingAnchor = extractAnchorId(lines[bounds.from]);
      const block = formatEntityMarkdown({ ...input, anchorId: input.anchorId || existingAnchor });
      lines.splice(bounds.from, bounds.to - bounds.from, ...block.split('\n'), '');
      const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
      return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
    }
  }

  const block = formatEntityMarkdown({ ...input, anchorId: input.anchorId || generateOntologyAnchorId('entity') });
  const nextBody = ensureSectionAndInsertBlock(body, 'entities', block);
  return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
}

export function upsertConceptInMarkdown(
  markdown: string,
  input: { anchorId?: string; name: string; description: string; boundary?: string; previousName?: string },
  fallbackId = 'personal',
): string {
  const escCell = (s: string) => String(s || '').replace(/\|/g, '｜').replace(/\r?\n/g, ' ').trim();
  const formatConceptRow = (anchorId?: string) => {
    const cleanName = escCell(stripAnchorComment(input.name));
    const nameCell = anchorId ? `${cleanName} <!-- id: ${anchorId} -->` : cleanName;
    return `| ${nameCell} | ${escCell(input.description)} | ${escCell(input.boundary || '')} |`;
  };
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const { sections } = sliceTopSections(body);
  const existing = sections.find((s) => s.key === 'concepts');
  const lookupName = (input.previousName || input.name).trim();

  if (existing) {
    let lastTableRow = -1;
    let openFence: CodeFenceChar | null = null;
    for (let i = existing.startLine + 1; i < existing.endLine; i++) {
      const nextFence = updateFenceState(lines[i], openFence);
      if (openFence !== null || nextFence !== null) {
        openFence = nextFence;
        continue;
      }
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('|')) {
        lastTableRow = i;
        const cells = trimmed.split('|').slice(1, -1).map((c) => c.trim());
        const cellAnchor = extractAnchorId(cells[0] || '');
        const cellName = stripAnchorComment(cells[0] || '');
        if ((cellAnchor && cellAnchor === lookupName) || (cellName && cellName === lookupName)) {
          lines[i] = formatConceptRow(input.anchorId || cellAnchor || generateOntologyAnchorId('concept'));
          const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
          return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
        }
      }
    }
    if (lastTableRow >= 0) {
      lines.splice(lastTableRow + 1, 0, formatConceptRow(input.anchorId || generateOntologyAnchorId('concept')));
      const nextBody = `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd()}\n`;
      return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
    }
  }

  const tableBlock = `| 概念 | 说明 | 边界提醒 |\n|---|---|---|\n${formatConceptRow(input.anchorId || generateOntologyAnchorId('concept'))}`;
  const nextBody = ensureSectionAndInsertBlock(body, 'concepts', tableBlock);
  return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
}

/**
 * Lazy anchor backfill helper: ensures every rule/entity/concept in `markdown` has
 * a unique hidden `<!-- id: ... -->` comment, recovering matching IDs from `previousRaw`
 * when present. Runs only on create/save/mutate so untouched existing files stay untouched.
 */
export function ensureOntologyMdAnchors(markdown: string, previousRaw?: string): string {
  const { frontmatter, body } = splitFrontmatter(markdown);
  if (!body) return markdown;

  const prevRuleAnchors = new Map<string, string>();
  const prevEntityAnchors = new Map<string, string>();
  const prevConceptAnchors = new Map<string, string>();
  if (previousRaw) {
    try {
      const prevParsed = parseOntologyMd(previousRaw);
      for (const r of prevParsed.rules) {
        if (r.anchorId) prevRuleAnchors.set(r.title.trim(), r.anchorId);
      }
      for (const e of prevParsed.entities) {
        if (e.anchorId) prevEntityAnchors.set(e.name.trim(), e.anchorId);
      }
      for (const c of prevParsed.concepts) {
        if (c.anchorId) prevConceptAnchors.set(c.name.trim(), c.anchorId);
      }
    } catch {
      // Previous raw parse failures never block stamping new anchors.
    }
  }

  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const usedIds = new Set<string>();
  let inCode = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const id = extractAnchorId(trimmed);
    if (id && !usedIds.has(id)) usedIds.add(id);
  }

  const takeUnique = (preferred: string | undefined, kind: 'rule' | 'entity' | 'concept'): string => {
    if (preferred && !usedIds.has(preferred)) {
      usedIds.add(preferred);
      return preferred;
    }
    let next = generateOntologyAnchorId(kind);
    while (usedIds.has(next)) next = generateOntologyAnchorId(kind);
    usedIds.add(next);
    return next;
  };

  let changed = false;
  inCode = false;
  let section: SectionKey | null = null;
  const seenOwnIds = new Set<string>();

  const nextLines = lines.map((line) => {
    const trimmed = line.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCode = !inCode;
      return line;
    }
    if (inCode) return line;
    const h2 = /^##\s+(.+?)\s*$/.exec(trimmed);
    if (h2) {
      section = classifySectionHeading(h2[1]);
      return line;
    }
    if (!section) return line;

    if (isRuleSectionKey(section) || section === 'entities') {
      const h3 = /^(\s*###\s+)(.+?)\s*$/.exec(line);
      if (!h3) return line;
      const existingId = extractAnchorId(h3[2]);
      if (existingId && !seenOwnIds.has(existingId)) {
        seenOwnIds.add(existingId);
        return line;
      }
      const kind: 'rule' | 'entity' = section === 'entities' ? 'entity' : 'rule';
      const cleanHeading = stripAnchorComment(h3[2]);
      const lookupName = kind === 'entity' ? normalizeH3LookupName(cleanHeading) : stripSourceTags(cleanHeading);
      const recovered = (kind === 'entity' ? prevEntityAnchors : prevRuleAnchors).get(lookupName);
      const id = takeUnique(recovered, kind);
      seenOwnIds.add(id);
      changed = true;
      return `${h3[1]}${cleanHeading} <!-- id: ${id} -->`;
    }

    if (section === 'concepts' && trimmed.startsWith('|')) {
      const cells = trimmed.split('|').slice(1, -1).map((c) => c.trim());
      if (cells.length < 2) return line;
      if (cells.every((c) => /^[-:\s]+$/.test(c))) return line;
      const cleanCol0 = stripAnchorComment(cells[0]);
      if (!cleanCol0 || /^(概念|名称|concept|name)$/i.test(cleanCol0)) return line;
      const existingId = extractAnchorId(cells[0]);
      if (existingId && !seenOwnIds.has(existingId)) {
        seenOwnIds.add(existingId);
        return line;
      }
      const recovered = prevConceptAnchors.get(cleanCol0);
      const id = takeUnique(recovered, 'concept');
      seenOwnIds.add(id);
      changed = true;
      const indentMatch = /^(\s*)/.exec(line);
      const indent = indentMatch ? indentMatch[1] : '';
      cells[0] = `${cleanCol0} <!-- id: ${id} -->`;
      return `${indent}| ${cells.join(' | ')} |`;
    }

    return line;
  });

  if (!changed) return markdown;
  const cleanBody = nextLines.join('\n').replace(/^\n+/, '').trimEnd();
  return `${frontmatter ? `---\n${frontmatter.trim()}\n---\n\n` : ''}${cleanBody}\n`;
}

export function toggleIssueInMarkdown(markdown: string, issueText: string, resolved: boolean, fallbackId = 'personal'): string {
  const { frontmatter, body } = splitFrontmatter(markdown);
  const meta = parseFrontmatter(frontmatter, fallbackId);
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  const needle = stripSourceTags(issueText).trim();
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*[-*]\s+\[)([ xX])(\]\s+)(.+)$/.exec(lines[i]);
    if (!m) continue;
    if (stripSourceTags(m[4]).trim() === needle) {
      lines[i] = `${m[1]}${resolved ? 'x' : ' '}${m[3]}${m[4]}`;
      break;
    }
  }
  const nextBody = `${lines.join('\n').trimEnd()}\n`;
  return `${serializeFrontmatter(meta)}\n\n${nextBody.replace(/^\n+/, '')}`;
}

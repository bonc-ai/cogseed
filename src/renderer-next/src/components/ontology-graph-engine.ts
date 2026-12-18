/* 本体关系图组件：100% 本地实时确定性排版（方案 A：规则为主自动导图融合，多对象自动有向知识网，全局展示跨本体引用）。 */
import { documentButton } from './documentControls';

import {
  buildGraphModel, layoutGraph, bezierEdge, today, clip,
  type GraphDoc, type GraphRecord, type GraphText, type GraphNode, type GraphModel,
  type ModelOptions, type Box, type Size, type Point,
} from './ontologyGraphModel';

type Selected = { kind: 'node' | 'edge'; id: string };
type GraphOptions = ModelOptions & {
  doc: GraphDoc; moduleId: string; showProBoxes?: boolean; initialSelection?: Selected;
  onOpenModuleGraph?: (id: string) => void;
  onSelect?: (payload: { recordId?: string; kind?: string; open?: boolean }) => void;
  onInspectorClose?: () => void;
};
type Drag = { pointerId: number; startX: number; startY: number; originX: number; originY: number; moved: boolean }
  & ({ type: 'node'; id: string } | { type: 'pan' });

export const ontologyGraph = (() => {
  const MIN_SCALE = 0.28;
  const MAX_SCALE = 2.2;

  function escapeHtml(value: unknown) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[ch] ?? ch);
  }

  function mount(container: HTMLElement, options: GraphOptions) {
    if (!container || !options?.doc) throw new Error('Ontology graph requires a container and document');
    let current = { ...options };
    let destroyed = false;
    let showSchema = Boolean(options.showSchema);
    let showProBoxes = Boolean(options.showProBoxes);
    let model: GraphModel;
    let positions = new Map<string, Point>();
    const userDragged = new Map<string, Point>();
    let selection: Selected | null = options.initialSelection && ['node', 'edge'].includes(options.initialSelection.kind) && options.initialSelection.id
      ? { kind: options.initialSelection.kind, id: String(options.initialSelection.id) }
      : null;
    let hoveredNodeId = '';
    let scale = 1;
    let pan = { x: 0, y: 0 };
    let drag: Drag | null = null;

    const text: GraphText = (key, fallback, vars) => (
      typeof current.text === 'function' ? current.text(key, fallback, vars) : fallback
    );
    const uiBtn = (label: string, className: string, attrs: Record<string, string | boolean> = {}, role: Parameters<typeof documentButton>[0]["role"] = 'ghost', size: Parameters<typeof documentButton>[0]['size'] = 'sm', icon = '') => (
      documentButton({ label, role, size, className, icon, attrs })
    );

    function sourceLabel(record: GraphRecord) {
      const parts = [record?.source?.label || text('unknown', '来源未注明')];
      if (record?.source?.kind === 'legacy') parts.push(text('legacy', '旧来源 · 只读'));
      else if (record?.status && record.status !== 'active') parts.push(text('readOnly', '历史记录 · 只读'));
      return parts.join(' · ');
    }

    function summaryText() {
      if (!model) return '';
      if (model.mode === 'global') {
        return text('graphGlobalSummary', '全局本体关系图 · {modules} 个本体 · {refs} 条引用', {
          modules: model.stats.modules || 0,
          refs: model.stats.references || 0,
        });
      }
      const parts = [];
      if (model.stats.entities) parts.push(text('mdOverviewEntities', '{count} 个对象', { count: model.stats.entities }));
      if (model.stats.facts) parts.push(text('mdOverviewFacts', '{count} 条事实', { count: model.stats.facts }));
      if (model.stats.rules) parts.push(text('cardRulesSummary', '{count} 条规则', { count: model.stats.rules }));
      if (model.hiddenCount) parts.push(text('graphTruncatedShort', '展示 {shown}/{total}', { shown: model.nodes.length, total: model.totalNodes }));
      const modeLabel = model.mode === 'mindmap' ? text('graphModeMindmap', '结构导图') : text('graphModeNetwork', '知识关系网');
      return `${modeLabel}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
    }

    function boxTooltip(kind: string) {
      if (kind === 'rule' || kind === 'group') {
        return `${text('graphBoxRLabel', '规则 ↔ R-Box')} · ${text('graphBoxRDesc', '面向 Agent 协作的行为规则与约束层')}`;
      }
      if (kind === 'schema') {
        return `${text('graphBoxTLabel', '概念与边界 ↔ T-Box')} · ${text('graphBoxTDesc', '概念定义与防混淆边界层')}`;
      }
      if (kind === 'entity' || kind === 'entity-root') {
        return `${text('graphBoxALabel', '实体与关系 ↔ A-Box')} · ${text('graphBoxADesc', '具体对象、关系与事实状态层')}`;
      }
      return '';
    }

    function nodeCardHtml(node: GraphNode) {
      const boxBadge = (tag: string) => (showProBoxes ? `<span class="cog-og-box-tag" title="${escapeHtml(boxTooltip(node.kind))}">${tag}</span>` : '');
      const cardTip = showProBoxes && boxTooltip(node.kind) ? ` title="${escapeHtml(boxTooltip(node.kind))}"` : '';
      if (node.kind === 'entity-root') {
        const attrsHtml = (node.attrs || []).slice(0, 5).map(attr => (
          `<div class="cog-og-attr-row"><span class="cog-og-attr-key">${escapeHtml(attr.key)}</span><span class="cog-og-attr-val">${escapeHtml(attr.value)}</span></div>`
        )).join('');
        const moreCount = Math.max(0, (node.attrs || []).length - 5);
        return `<div class="cog-og-card cog-og-card--root" style="width:${node.w}px"${cardTip}><div class="cog-og-card-meta"><span class="cog-og-pill is-brand">${escapeHtml(node.typeName)}</span><span class="cog-og-card-kicker">${escapeHtml(text('graphCoreSubject', '核心主体'))}</span>${boxBadge('A-Box')}</div><div class="cog-og-card-title cog-og-card-title--lg">${escapeHtml(node.title)}</div>${node.subtitle ? `<div class="cog-og-card-sub">${escapeHtml(node.subtitle)}</div>` : ''}${attrsHtml ? `<div class="cog-og-attr-list">${attrsHtml}${moreCount ? `<div class="cog-og-attr-more">+${moreCount}</div>` : ''}</div>` : ''}</div>`;
      }
      if (node.kind === 'module-root') {
        return `<div class="cog-og-card cog-og-card--root" style="width:${node.w}px"><div class="cog-og-card-meta"><span class="cog-og-pill is-brand">${escapeHtml(node.subtitle)}</span></div><div class="cog-og-card-title cog-og-card-title--lg">${escapeHtml(node.title)}</div>${node.description ? `<p class="cog-og-card-desc">${escapeHtml(clip(node.description, 90))}</p>` : ''}</div>`;
      }
      if (node.kind === 'group') {
        return `<div class="cog-og-card cog-og-card--group is-${escapeHtml(node.tone || 'muted')}" style="width:${node.w}px"${cardTip}><div class="cog-og-group-head"><span class="cog-og-dot is-${escapeHtml(node.tone || 'muted')}" aria-hidden="true"></span><span class="cog-og-card-title">${escapeHtml(node.title)}</span>${boxBadge('R-Box')}</div><div class="cog-og-card-sub">${escapeHtml(node.badge)}</div></div>`;
      }
      if (node.kind === 'rule') {
        const badge = node.standing
          ? `<span class="cog-og-standing-tag"><span class="cog-og-dot is-success" aria-hidden="true"></span>${escapeHtml(text('standingShort', '通用'))}</span>`
          : `<span class="cog-og-ondemand-tag">${escapeHtml(text('onDemandShort', '场景'))}</span>`;
        return `<div class="cog-og-card cog-og-card--rule${node.standing ? ' is-standing' : ' is-ondemand'}" style="width:${node.w}px"${cardTip}><div class="cog-og-rule-head"><span class="cog-og-card-title">${escapeHtml(node.title)}</span>${badge}${boxBadge('R-Box')}</div>${node.summary ? `<p class="cog-og-card-desc">${escapeHtml(clip(node.summary, 76))}</p>` : ''}</div>`;
      }
      if (node.kind === 'schema') {
        return `<div class="cog-og-card cog-og-card--schema" style="width:${node.w}px"${cardTip}><div class="cog-og-card-meta"><span class="cog-og-card-title">${escapeHtml(node.title)}</span>${boxBadge('T-Box')}</div>${node.summary ? `<div class="cog-og-card-sub">${escapeHtml(clip(node.summary, 48))}</div>` : ''}</div>`;
      }
      if (node.kind === 'reference') {
        return `<div class="cog-og-card cog-og-card--ref" style="width:${node.w}px"><div class="cog-og-card-meta"><span class="cog-og-card-kicker">${escapeHtml(node.subtitle)}</span></div><div class="cog-og-card-title">${escapeHtml(node.title)}</div></div>`;
      }
      if (node.kind === 'module') {
        return `<div class="cog-og-card cog-og-card--module${node.scopeKind === 'personal' ? ' is-personal' : ''}" style="width:${node.w}px"><div class="cog-og-card-meta"><span class="cog-og-pill${node.scopeKind === 'personal' ? ' is-brand' : ''}">${escapeHtml(node.scopeLabel)}</span>${node.isPrivate ? `<span class="cog-og-card-kicker">${escapeHtml(text('privateAccessShort', '仅自己'))}</span>` : ''}</div><div class="cog-og-card-title cog-og-card-title--lg">${escapeHtml(node.title)}</div>${node.description ? `<p class="cog-og-card-desc">${escapeHtml(clip(node.description, 72))}</p>` : ''}<div class="cog-og-card-foot">${escapeHtml(node.stats)}</div></div>`;
      }
      const attrs = (node.attrs || []).slice(0, 2).map(attr => (
        `<div class="cog-og-card-attr"><b>${escapeHtml(attr.key)}：</b>${escapeHtml(clip(attr.value, 32))}</div>`
      )).join('');
      const isSkillNode = Boolean(node.record?.isSkill || String(node.record?.id || '').startsWith('skill-'));
      return `<div class="cog-og-card cog-og-card--entity${node.referenced ? ' is-referenced' : ''}${isSkillNode ? ' is-skill' : ''}" style="width:${node.w}px"${isSkillNode ? '' : cardTip}><div class="cog-og-card-meta"><span class="cog-og-pill is-brand">${escapeHtml(node.typeName)}</span>${node.referenced ? `<span class="cog-og-card-kicker">${escapeHtml(text('reference', '引用'))}</span>` : ''}${isSkillNode ? '' : boxBadge('A-Box')}</div><div class="cog-og-card-title">${escapeHtml(node.title)}</div>${attrs}</div>`;
    }

    function legendHtml() {
      if (!model || !model.nodes.length) return '';
      const schemaLabel = showProBoxes
        ? `${text('graphConceptOverlay', '概念与边界')} (T-Box)`
        : text('graphConceptOverlay', '概念与边界');
      const items = [];
      if (model.mode === 'global') {
        items.push(['brand', text('personal', '个人本体')], ['success', text('project', '项目 / 知识本体')], ['muted', text('reference', '引用关系')]);
      } else if (model.mode === 'mindmap') {
        items.push(
          ['brand', showProBoxes ? `${text('graphLegendSubject', '主体与事实')} (A-Box)` : text('graphLegendSubject', '主体与事实')],
          ['success', showProBoxes ? `${text('standingRulesTitle', '通用规则')} (R-Box)` : text('standingRulesTitle', '通用规则')],
          ['muted', showProBoxes ? `${text('onDemandRulesTitle', '场景规则')} (R-Box)` : text('onDemandRulesTitle', '场景规则')],
        );
        if (showSchema && model.schemaCount) items.push(['warning', schemaLabel]);
      } else {
        items.push(
          ['brand', showProBoxes ? `${text('objects', '对象')} (A-Box)` : text('objects', '对象')],
          ['success', text('relations', '关系连线')],
          ['warning', showProBoxes ? `${text('rules', '规则约束')} (R-Box)` : text('rules', '规则约束')],
        );
        if (showSchema && model.schemaCount) items.push(['muted', schemaLabel]);
      }
      return `<div class="cog-og-legend" aria-hidden="true">${items.map(([tone, label]) => `<span class="cog-og-legend-item"><span class="cog-og-dot is-${tone}"></span>${escapeHtml(label)}</span>`).join('')}</div>`;
    }

    function proBoxesStripHtml() {
      if (!showProBoxes || !model || !model.nodes.length) return '';
      const items = [
        ['R-Box', text('graphBoxRLabel', '规则 ↔ R-Box'), text('graphBoxRDesc', '面向 Agent 协作的行为规则与约束层')],
        ['A-Box', text('graphBoxALabel', '实体与关系 ↔ A-Box'), text('graphBoxADesc', '具体对象、关系与事实状态层')],
        ['T-Box', text('graphBoxTLabel', '概念与边界 ↔ T-Box'), text('graphBoxTDesc', '概念定义与防混淆边界层')],
      ];
      return `<div class="cog-og-pro-strip" role="note">${items.map(([, label, desc]) => (
        `<span class="cog-og-pro-item" title="${escapeHtml(desc)}"><strong>${escapeHtml(label)}</strong><span>${escapeHtml(desc)}</span></span>`
      )).join('')}</div>`;
    }

    function createSvgEl(tag: string, attrs: Record<string, string | number> = {}) {
      const owner = container.ownerDocument || document;
      const node = owner.createElementNS('http://www.w3.org/2000/svg', tag);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
      return node;
    }

    function buildSvgLayer() {
      const svg = createSvgEl('svg', { class: 'cog-og-svg', 'aria-hidden': 'true' });
      const defs = createSvgEl('defs');
      for (const tone of ['primary', 'success', 'warning', 'muted']) {
        const marker = createSvgEl('marker', {
          id: `cog-og-arrow-${tone}`, viewBox: '0 0 10 10', refX: '8.5', refY: '5',
          markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse',
        });
        marker.appendChild(createSvgEl('path', { d: 'M 1 1.5 L 8.5 5 L 1 8.5 z', class: `cog-og-marker is-${tone}` }));
        defs.appendChild(marker);
      }
      svg.appendChild(defs);
      svg.appendChild(createSvgEl('g', { class: 'cog-og-edges-layer' }));
      return svg;
    }

    function measuredBoxes() {
      const boxes = new Map<string, Box>();
      const nodesLayer = container.querySelector<HTMLElement>('.cog-og-nodes-layer');
      if (!nodesLayer) return boxes;
      const byId = new Map(model.nodes.map(node => [node.id, node]));
      for (const el of nodesLayer.querySelectorAll<HTMLElement>('[data-og-node]')) {
        const id = el.dataset.ogNode ?? '';
        const pos = positions.get(id);
        const node = byId.get(id);
        if (!pos || !node) continue;
        boxes.set(id, {
          x: pos.x,
          y: pos.y,
          w: el.offsetWidth || node.w,
          h: el.offsetHeight || node.h,
        });
      }
      return boxes;
    }

    function syncTransform() {
      const world = container.querySelector<HTMLElement>('.cog-og-world');
      if (world) world.style.transform = `translate(${pan.x}px, ${pan.y}px) scale(${scale})`;
      const zoom = container.querySelector<HTMLElement>('[data-og-zoom-value]');
      if (zoom) zoom.textContent = `${Math.round(scale * 100)}%`;
    }

    function paintEdges() {
      const edgesGroup = container.querySelector<HTMLElement>('.cog-og-edges-layer');
      const labelsLayer = container.querySelector<HTMLElement>('.cog-og-edge-labels-layer');
      if (!edgesGroup || !labelsLayer || !model) return;
      edgesGroup.replaceChildren();
      labelsLayer.replaceChildren();

      const boxes = measuredBoxes();
      const pairCounts = new Map<string, number>();
      for (const edge of model.edges) {
        const boxA = boxes.get(edge.from);
        const boxB = boxes.get(edge.to);
        if (!boxA || !boxB) continue;
        const pairKey = [edge.from, edge.to].sort().join('\0');
        const idx = pairCounts.get(pairKey) || 0;
        pairCounts.set(pairKey, idx + 1);
        const { d, mid } = bezierEdge(boxA, boxB, idx);
        const tone = edge.tone || 'muted';

        const g = createSvgEl('g', {
          class: `cog-og-edge cog-og-edge--${edge.kind} is-${tone}${edge.uncertain ? ' is-uncertain' : ''}`,
          'data-og-edge': edge.id,
        });
        g.appendChild(createSvgEl('path', { class: 'cog-og-edge-hit', d }));
        const lineAttrs: Record<string, string> = { class: 'cog-og-edge-line', d };
        if (edge.kind !== 'branch') lineAttrs['marker-end'] = `url(#cog-og-arrow-${tone})`;
        g.appendChild(createSvgEl('path', lineAttrs));
        edgesGroup.appendChild(g);

        if (edge.label) {
          const owner = container.ownerDocument || document;
          const pill = owner.createElement('span');
          pill.className = `cog-og-edge-pill is-${tone}`;
          pill.setAttribute('role', 'button');
          pill.setAttribute('tabindex', '0');
          pill.dataset.ogEdge = edge.id;
          pill.style.left = `${mid.x}px`;
          pill.style.top = `${mid.y}px`;
          pill.textContent = edge.label;
          labelsLayer.appendChild(pill);
        }
      }
      syncHighlight();
    }

    function syncHighlight() {
      if (!model) return;
      const focusNode = hoveredNodeId || (selection?.kind === 'node' ? selection.id : '');
      const focusEdge = !hoveredNodeId && selection?.kind === 'edge' ? selection.id : '';
      const activeNodes = new Set<string>();
      const activeEdges = new Set<string>();
      if (focusNode) {
        activeNodes.add(focusNode);
        for (const edge of model.edges) {
          if (edge.from === focusNode || edge.to === focusNode) {
            activeEdges.add(edge.id);
            activeNodes.add(edge.from);
            activeNodes.add(edge.to);
          }
        }
      } else if (focusEdge) {
        const edge = model.edges.find(item => item.id === focusEdge);
        if (edge) {
          activeEdges.add(edge.id);
          activeNodes.add(edge.from);
          activeNodes.add(edge.to);
        }
      }
      const dimming = Boolean(focusNode || focusEdge);
      container.querySelectorAll<HTMLElement>('[data-og-node]').forEach(el => {
        const id = el.dataset.ogNode ?? '';
        el.classList.toggle('is-dimmed', dimming && !activeNodes.has(id));
        el.classList.toggle('is-selected', selection?.kind === 'node' && selection.id === id);
      });
      container.querySelectorAll<HTMLElement>('.cog-og-edge').forEach(el => {
        const id = el.dataset.ogEdge ?? '';
        el.classList.toggle('is-dimmed', dimming && !activeEdges.has(id));
        el.classList.toggle('is-highlighted', activeEdges.has(id));
        el.classList.toggle('is-selected', selection?.kind === 'edge' && selection.id === id);
      });
      container.querySelectorAll<HTMLElement>('.cog-og-edge-pill').forEach(el => {
        const id = el.dataset.ogEdge ?? '';
        el.classList.toggle('is-dimmed', dimming && !activeEdges.has(id));
        el.classList.toggle('is-selected', selection?.kind === 'edge' && selection.id === id);
      });
    }

    function fit() {
      const stage = container.querySelector<HTMLElement>('.cog-og-stage');
      if (!stage || !model?.nodes.length) return;
      const rect = stage.getBoundingClientRect();
      if (rect.width < 120 || rect.height < 120) return;
      const boxes = measuredBoxes();
      if (!boxes.size) return;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const box of boxes.values()) {
        minX = Math.min(minX, box.x);
        minY = Math.min(minY, box.y);
        maxX = Math.max(maxX, box.x + box.w);
        maxY = Math.max(maxY, box.y + box.h);
      }
      const padX = 52, padY = 60;
      const availW = Math.max(120, rect.width - padX * 2);
      const availH = Math.max(120, rect.height - padY * 2);
      const contentW = Math.max(1, maxX - minX);
      const contentH = Math.max(1, maxY - minY);
      scale = Math.min(1.06, Math.max(MIN_SCALE, Math.min(availW / contentW, availH / contentH)));
      pan = {
        x: (rect.width - contentW * scale) / 2 - minX * scale,
        y: (rect.height - contentH * scale) / 2 - minY * scale,
      };
      syncTransform();
    }

    function centerOnNode(nodeId?: string) {
      if (!nodeId) return;
      const stage = container.querySelector<HTMLElement>('.cog-og-stage');
      const box = measuredBoxes().get(nodeId);
      if (!stage || !box) return;
      const rect = stage.getBoundingClientRect();
      scale = Math.max(scale, 0.92);
      pan = {
        x: rect.width / 2 - (box.x + box.w / 2) * scale,
        y: rect.height / 2 - (box.y + box.h / 2) * scale,
      };
      syncTransform();
    }

    function renderInspector() {
      const body = container.querySelector<HTMLElement>('.cog-og-body');
      const panel = container.querySelector<HTMLElement>('.cog-og-inspector');
      if (!body || !panel || !model) return;
      if (!selection) {
        body.classList.add('is-collapsed');
        panel.innerHTML = '';
        return;
      }
      const item = selection.kind === 'node'
        ? model.nodes.find(n => n.id === selection?.id)
        : model.edges.find(e => e.id === selection?.id);
      if (!item) {
        selection = null;
        body.classList.add('is-collapsed');
        panel.innerHTML = '';
        return;
      }
      body.classList.remove('is-collapsed');
      const closeBtn = documentButton({ iconOnly: true, label: text('closeDetails', '关闭详情'), icon: 'x',
        size: 'sm', className: 'cog-og-inspector-close', attrs: { 'data-og-inspector-close': '' } });

      if ('title' in item) {
        const kindLabel = item.kind === 'entity-root' ? text('graphCoreSubject', '核心主体')
          : item.kind === 'module-root' || item.kind === 'module' ? text('module', '本体模块')
            : item.kind === 'entity' ? text('objects', '具体对象')
              : item.kind === 'rule' ? (item.standing ? text('standingRulesTitle', '通用规则') : text('onDemandRulesTitle', '场景规则'))
                : item.kind === 'group' ? text('graphRuleGroup', '规则分组')
                  : item.kind === 'reference' ? text('reference', '引用')
                    : (showProBoxes ? `${text('graphConceptOverlay', '概念与边界')} (T-Box)` : text('graphConceptOverlay', '概念与边界'));

        const attrsHtml = item.attrs?.length
          ? `<div class="cog-og-inspector-section"><h4>${escapeHtml(text('facts', '已知事实'))} (${item.attrs.length})</h4>${item.attrs.map(a => `<div class="cog-og-inspector-kv"><span class="cog-og-inspector-k">${escapeHtml(a.key)}</span><span class="cog-og-inspector-v">${escapeHtml(a.value)}</span></div>`).join('')}</div>`
          : '';
        const exceptionHtml = item.exception
          ? `<div class="cog-og-inspector-note"><b>${escapeHtml(text('exception', '例外'))}：</b>${escapeHtml(item.exception)}</div>`
          : '';
        const connected = model.edges.filter(e => e.from === item.id || e.to === item.id);
        const relHtml = connected.length
          ? `<div class="cog-og-inspector-section"><h4>${escapeHtml(text('relations', '关联项'))} (${connected.length})</h4><div class="cog-og-inspector-links">${connected.map(edge => {
            const otherId = edge.from === item.id ? edge.to : edge.from;
            const other = model.nodes.find(n => n.id === otherId);
            if (!other) return '';
            const arrow = edge.from === item.id ? '→' : '←';
            return uiBtn(`${other.title} · ${arrow} ${edge.label || text('relation', '关联')}`, 'cog-og-detail-link', { 'data-og-jump': other.id }, 'ghost', 'sm');
          }).join('')}</div></div>`
          : '';
        const srcHtml = item.record
          ? `<div class="cog-og-inspector-source">${escapeHtml(text('source', '来源'))} · ${escapeHtml(sourceLabel(item.record))}</div>`
          : '';

        const actions = [];
        if (item.kind === 'module' && typeof current.onOpenModuleGraph === 'function') {
          actions.push(uiBtn(text('viewModuleGraph', '查看本体内关系图'), 'cog-og-open-primary', { 'data-og-module-graph': item.id }, 'primary', 'sm'));
        }
        actions.push(uiBtn(text('graphCenterNode', '居中聚焦'), 'cog-og-open-secondary', { 'data-og-center-node': item.id }, 'secondary', 'sm'));
        if (item.record && item.kind !== 'group') {
          actions.push(uiBtn(text('openDetails', '在文档中定位'), 'cog-og-open-secondary', { 'data-og-open': item.record.id, 'data-og-open-kind': item.record.kind }, item.kind === 'module' ? 'secondary' : 'primary', 'sm'));
        }

        panel.innerHTML = `<div class="cog-og-inspector-head"><span class="cog-og-pill is-brand">${escapeHtml(kindLabel)}</span>${closeBtn}</div><div class="cog-og-inspector-body"><h3>${escapeHtml(item.fullTitle || item.title)}</h3>${item.stats ? `<div class="cog-og-inspector-stats">${escapeHtml(item.stats)}</div>` : ''}${item.description || item.summary ? `<p class="cog-og-inspector-text">${escapeHtml(item.description || item.summary)}</p>` : ''}${exceptionHtml}${attrsHtml}${relHtml}${srcHtml}</div><div class="cog-og-inspector-actions">${actions.join('')}</div>`;
      } else {
        const fromNode = model.nodes.find(n => n.id === item.from);
        const toNode = model.nodes.find(n => n.id === item.to);
        const kindLabel = item.kind === 'reference' ? text('reference', '跨本体引用')
          : item.kind === 'rule' ? text('graphRuleConstraint', '规则约束')
            : item.kind === 'schema' ? text('graphConceptOverlay', '概念与边界')
              : text('relation', '语义关系');
        const validity = item.record?.validity;
        const validityHtml = validity
          ? `<div class="cog-og-inspector-source">${escapeHtml(text('validity', '有效时间'))}：${escapeHtml(validity.from || text('unknownDate', '开始时间未确认'))} → ${escapeHtml(validity.until || text('ongoing', '持续有效'))}</div>`
          : '';
        const srcHtml = item.record
          ? `<div class="cog-og-inspector-source">${escapeHtml(text('source', '来源'))} · ${escapeHtml(sourceLabel(item.record))}</div>`
          : '';
        const openBtn = item.record
          ? uiBtn(text('openDetails', '在文档中定位'), 'cog-og-open-primary', { 'data-og-open': item.record.id, 'data-og-open-kind': item.record.kind }, 'primary', 'sm')
          : '';
        panel.innerHTML = `<div class="cog-og-inspector-head"><span class="cog-og-pill is-brand">${escapeHtml(kindLabel)}</span>${closeBtn}</div><div class="cog-og-inspector-body"><h3>${escapeHtml(item.fullLabel || item.label || text('relation', '关联'))}</h3><div class="cog-og-edge-endpoints">${fromNode ? uiBtn(fromNode.title, 'cog-og-detail-link', { 'data-og-jump': fromNode.id }, 'ghost', 'sm') : ''}<div class="cog-og-edge-arrow">↓ ${escapeHtml(item.fullLabel || item.label || text('relation', '关联'))}</div>${toNode ? uiBtn(toNode.title, 'cog-og-detail-link', { 'data-og-jump': toNode.id }, 'ghost', 'sm') : ''}</div>${validityHtml}${srcHtml}</div>${openBtn ? `<div class="cog-og-inspector-actions">${openBtn}</div>` : ''}`;
      }
    }

    function computePositions() {
      const measured = new Map<string, Size>();
      const nodesLayer = container.querySelector<HTMLElement>('.cog-og-nodes-layer');
      if (nodesLayer) {
        for (const el of nodesLayer.querySelectorAll<HTMLElement>('[data-og-node]')) {
          if (el.offsetWidth > 0 && el.offsetHeight > 0) {
            measured.set(el.dataset.ogNode ?? '', { w: el.offsetWidth, h: el.offsetHeight });
          }
        }
      }
      const computed = layoutGraph(model, measured.size ? measured : null);
      positions = new Map<string, Point>();
      for (const node of model.nodes) {
        const pinned = userDragged.get(node.id);
        positions.set(node.id, pinned ? { ...pinned } : (computed.get(node.id) || { x: 0, y: 0 }));
      }
      if (nodesLayer) {
        for (const el of nodesLayer.querySelectorAll<HTMLElement>('[data-og-node]')) {
          const p = positions.get(el.dataset.ogNode ?? '');
          if (p) { el.style.left = `${p.x}px`; el.style.top = `${p.y}px`; }
        }
      }
    }

    function render(preserveCamera = false) {
      model = buildGraphModel(current.doc, current.moduleId || '', {
        at: current.at || today(),
        showSchema,
        isStanding: current.isStanding,
        text,
      });

      if (selection) {
        const stillExists = selection.kind === 'node'
          ? model.nodes.some(n => n.id === selection?.id)
          : model.edges.some(e => e.id === selection?.id);
        if (!stillExists) selection = null;
      }

      const initialPos = layoutGraph(model);
      positions = new Map<string, Point>();
      for (const node of model.nodes) {
        const pinned = userDragged.get(node.id);
        positions.set(node.id, pinned ? { ...pinned } : (initialPos.get(node.id) || { x: 0, y: 0 }));
      }

      const schemaLabel = showProBoxes
        ? `${text('graphConceptOverlay', '概念与边界')} (T-Box)`
        : text('graphConceptOverlay', '概念与边界');
      const schemaBtn = current.moduleId && model.schemaCount > 0
        ? uiBtn(
          schemaLabel,
          showSchema ? 'cog-og-schema-btn is-active' : 'cog-og-schema-btn',
          {
            'data-og-control': 'schema',
            'aria-pressed': String(showSchema),
            title: showProBoxes
              ? text('graphBoxTDesc', '概念定义与防混淆边界层')
              : text('graphConceptOverlayHint', '叠加概念与边界定义层'),
          },
          'ghost', 'sm', 'layout-grid',
        )
        : '';
      const proBtn = model.nodes.length > 0
        ? uiBtn(
          text('graphProViewToggle', '专业视图'),
          showProBoxes ? 'cog-og-schema-btn is-active' : 'cog-og-schema-btn',
          {
            'data-og-control': 'pro-boxes',
            'aria-pressed': String(showProBoxes),
            title: text('graphProViewHint', '切换术语对照说明'),
          },
          'ghost', 'sm',
        )
        : '';
      const topRightHtml = (schemaBtn || proBtn) ? `<div class="cog-og-top-right">${schemaBtn}${proBtn}</div>` : '';

      const dockHtml = `<div class="cog-og-dock" role="toolbar" aria-label="${escapeHtml(text('graphControls', '画布视图控制'))}">${uiBtn('−', 'cog-og-dock-btn', { 'data-og-control': 'out', 'aria-label': text('zoomOut', '缩小') })}<span class="cog-og-zoom-value" data-og-zoom-value>100%</span>${uiBtn('+', 'cog-og-dock-btn', { 'data-og-control': 'in', 'aria-label': text('zoomIn', '放大') })}<span class="cog-og-dock-sep" aria-hidden="true"></span>${uiBtn(text('zoomReset', '适应画面'), 'cog-og-dock-btn', { 'data-og-control': 'fit' })}${uiBtn(text('graphResetView', '重置'), 'cog-og-dock-btn', { 'data-og-control': 'reset' })}</div>`;

      const nodesMarkup = model.nodes.map(node => {
        const p = positions.get(node.id) || { x: 0, y: 0 };
        return `<div class="cog-og-node cog-og-node--${escapeHtml(node.kind)}" data-og-node="${escapeHtml(node.id)}" role="button" tabindex="0" aria-label="${escapeHtml(node.fullTitle || node.title)}" style="left:${p.x}px;top:${p.y}px">${nodeCardHtml(node)}</div>`;
      }).join('');

      const emptyMarkup = !model.nodes.length
        ? `<div class="cog-og-empty">${escapeHtml(text('graphEmpty', '还没有可展示的内容。'))}</div>`
        : '';

      container.innerHTML = `<div class="cog-og cog-og--cards cog-og--${escapeHtml(model.mode)}"><div class="cog-og-body${selection ? '' : ' is-collapsed'}"><div class="cog-og-stage" data-og-stage><div class="cog-og-world"><div class="cog-og-svg-host"></div><div class="cog-og-edge-labels-layer"></div><div class="cog-og-nodes-layer">${nodesMarkup}</div></div><div class="cog-og-top-left"><span class="cog-og-summary-pill"><span class="cog-og-dot is-brand" aria-hidden="true"></span>${escapeHtml(summaryText())}</span></div>${topRightHtml}${proBoxesStripHtml()}${legendHtml()}${dockHtml}${emptyMarkup}</div><aside class="cog-og-inspector" aria-label="${escapeHtml(text('graphDetails', '所选内容'))}"></aside></div></div>`;

      const svgHost = container.querySelector<HTMLElement>('.cog-og-svg-host');
      if (svgHost) svgHost.appendChild(buildSvgLayer());

      renderInspector();
      window.requestAnimationFrame(() => {
        if (destroyed) return;
        computePositions();
        paintEdges();
        if (preserveCamera) syncTransform();
        else fit();
      });
    }

    function selectItem(kind: Selected['kind'], id?: string) {
      if (!id) return;
      selection = { kind, id };
      syncHighlight();
      renderInspector();
      const item = kind === 'node' ? model?.nodes.find(n => n.id === id) : model?.edges.find(e => e.id === id);
      if (item?.record) {
        const shouldOpen = Boolean(
          item.kind === 'reference'
          || item.record.isSkill
          || String(item.record.id || '').startsWith('skill-'),
        );
        current.onSelect?.({ recordId: item.record.id, kind: item.record.kind, ...(shouldOpen ? { open: true } : {}) });
      }
    }

    function zoomAroundCenter(factor: number) {
      const stage = container.querySelector<HTMLElement>('.cog-og-stage');
      if (!stage) return;
      const rect = stage.getBoundingClientRect();
      const cx = rect.width / 2, cy = rect.height / 2;
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * factor));
      pan = { x: cx - (cx - pan.x) * (next / scale), y: cy - (cy - pan.y) * (next / scale) };
      scale = next;
      syncTransform();
    }

    function onPointerDown(event: PointerEvent) {
      if (!(event.target instanceof Element)) return;
      if (event.button !== 0 || !event.target.closest<HTMLElement>('[data-og-stage]')) return;
      if (event.target.closest<HTMLElement>('.cog-og-dock,.cog-og-top-right,.cog-og-legend,.cog-og-pro-strip')) return;

      const nodeEl = event.target.closest<HTMLElement>('[data-og-node]');
      if (nodeEl) {
        const id = nodeEl.dataset.ogNode;
        if (!id) return;
        const pos = positions.get(id) || { x: 0, y: 0 };
        drag = {
          type: 'node', id, startX: event.clientX, startY: event.clientY,
          originX: pos.x, originY: pos.y, moved: false, pointerId: event.pointerId,
        };
        container.querySelector<HTMLElement>('[data-og-stage]')?.setPointerCapture?.(event.pointerId);
        return;
      }

      const edgeEl = event.target.closest<HTMLElement>('[data-og-edge]');
      if (edgeEl) {
        selectItem('edge', edgeEl.dataset.ogEdge);
        return;
      }

      drag = {
        type: 'pan', startX: event.clientX, startY: event.clientY,
        originX: pan.x, originY: pan.y, moved: false, pointerId: event.pointerId,
      };
      const stage = container.querySelector<HTMLElement>('[data-og-stage]');
      stage?.classList.add('is-panning');
      stage?.setPointerCapture?.(event.pointerId);
    }

    function onPointerMove(event: PointerEvent) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.hypot(dx, dy) > 3) drag.moved = true;
      if (!drag.moved) return;

      if (drag.type === 'node') {
        const nextPos = { x: drag.originX + dx / scale, y: drag.originY + dy / scale };
        positions.set(drag.id, nextPos);
        userDragged.set(drag.id, nextPos);
        const escapedId = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
          ? CSS.escape(drag.id)
          : String(drag.id).replace(/["\\]/g, '\\$&');
        const el = container.querySelector<HTMLElement>(`[data-og-node="${escapedId}"]`);
        if (el) { el.style.left = `${nextPos.x}px`; el.style.top = `${nextPos.y}px`; }
        paintEdges();
      } else {
        pan = { x: drag.originX + dx, y: drag.originY + dy };
        syncTransform();
      }
    }

    function onPointerUp(event: PointerEvent) {
      if (!drag || event.pointerId !== drag.pointerId) return;
      const was = drag;
      drag = null;
      container.querySelector<HTMLElement>('[data-og-stage]')?.classList.remove('is-panning');
      if (!was.moved && event.type !== 'pointercancel') {
        if (was.type === 'node') selectItem('node', was.id);
        else if (selection) {
          selection = null;
          current.onInspectorClose?.();
          syncHighlight();
          renderInspector();
        }
      }
    }

    function onClick(event: MouseEvent) {
      if (!(event.target instanceof Element)) return;
      const control = event.target.closest<HTMLElement>('[data-og-control]');
      if (control) {
        const action = control.dataset.ogControl;
        if (action === 'in') zoomAroundCenter(1.18);
        else if (action === 'out') zoomAroundCenter(1 / 1.18);
        else if (action === 'fit') fit();
        else if (action === 'reset') { userDragged.clear(); selection = null; render(false); }
        else if (action === 'schema') { showSchema = !showSchema; userDragged.clear(); render(false); }
        else if (action === 'pro-boxes') { showProBoxes = !showProBoxes; render(true); }
        return;
      }
      if (event.target.closest<HTMLElement>('[data-og-inspector-close]')) {
        selection = null;
        current.onInspectorClose?.();
        syncHighlight();
        renderInspector();
        return;
      }
      const jump = event.target.closest<HTMLElement>('[data-og-jump]');
      if (jump) {
        selectItem('node', jump.dataset.ogJump);
        centerOnNode(jump.dataset.ogJump);
        return;
      }
      const centerBtn = event.target.closest<HTMLElement>('[data-og-center-node]');
      if (centerBtn) { centerOnNode(centerBtn.dataset.ogCenterNode); return; }
      const moduleGraphBtn = event.target.closest<HTMLElement>('[data-og-module-graph]');
      if (moduleGraphBtn?.dataset.ogModuleGraph) { current.onOpenModuleGraph?.(moduleGraphBtn.dataset.ogModuleGraph); return; }
      const openBtn = event.target.closest<HTMLElement>('[data-og-open]');
      if (openBtn) {
        current.onSelect?.({ recordId: openBtn.dataset.ogOpen, kind: openBtn.dataset.ogOpenKind, open: true });
        return;
      }
    }

    function onKeyDown(event: KeyboardEvent) {
      if (!(event.target instanceof Element)) return;
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === 'Escape' && selection) {
        selection = null;
        current.onInspectorClose?.();
        syncHighlight();
        renderInspector();
        return;
      }
      if (event.key !== 'Enter' && event.key !== ' ') return;
      const target = event.target.closest<HTMLElement>('[data-og-node],[data-og-edge]');
      if (!target) return;
      event.preventDefault();
      if (target.dataset.ogNode) selectItem('node', target.dataset.ogNode);
      else selectItem('edge', target.dataset.ogEdge);
    }

    function onWheel(event: WheelEvent) {
      if (!(event.target instanceof Element)) return;
      const stage = event.target.closest<HTMLElement>('[data-og-stage]');
      if (!stage) return;
      event.preventDefault();
      const rect = stage.getBoundingClientRect();
      const mx = event.clientX - rect.left;
      const my = event.clientY - rect.top;
      const pixels = event.deltaMode === 1 ? event.deltaY * 40 : event.deltaMode === 2 ? event.deltaY * 800 : event.deltaY;
      const delta = Math.max(-120, Math.min(120, pixels));
      const next = Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale * Math.exp(-delta * 0.0011)));
      pan = { x: mx - (mx - pan.x) * (next / scale), y: my - (my - pan.y) * (next / scale) };
      scale = next;
      syncTransform();
    }

    function onPointerOver(event: PointerEvent) {
      if (!(event.target instanceof Element)) return;
      if (drag) return;
      const nodeEl = event.target.closest<HTMLElement>('[data-og-node]');
      if (!nodeEl) return;
      if (hoveredNodeId !== nodeEl.dataset.ogNode) {
        hoveredNodeId = nodeEl.dataset.ogNode ?? '';
        syncHighlight();
      }
    }

    function onPointerOut(event: PointerEvent) {
      if (!(event.target instanceof Element)) return;
      const nodeEl = event.target.closest<HTMLElement>('[data-og-node]');
      if (!nodeEl) return;
      if (event.relatedTarget instanceof Node && nodeEl.contains(event.relatedTarget)) return;
      if (hoveredNodeId === nodeEl.dataset.ogNode) {
        hoveredNodeId = '';
        syncHighlight();
      }
    }

    container.addEventListener('pointerdown', onPointerDown);
    container.addEventListener('pointermove', onPointerMove);
    container.addEventListener('pointerup', onPointerUp);
    container.addEventListener('pointercancel', onPointerUp);
    container.addEventListener('pointerover', onPointerOver);
    container.addEventListener('pointerout', onPointerOut);
    container.addEventListener('click', onClick);
    container.addEventListener('keydown', onKeyDown);
    container.addEventListener('wheel', onWheel, { passive: false });

    const resizeObserver = typeof ResizeObserver === 'function'
      ? new ResizeObserver(() => { if (!destroyed) fit(); })
      : null;
    resizeObserver?.observe(container);

    const controller = {
      update(next: Partial<GraphOptions>) {
        if (destroyed) return;
        const nextModule = next.moduleId === undefined ? current.moduleId : next.moduleId;
        const changedModule = nextModule !== current.moduleId;
        current = { ...current, ...next };
        if (changedModule) {
          userDragged.clear();
          selection = null;
          hoveredNodeId = '';
        }
        render(!changedModule);
      },
      destroy() {
        if (destroyed) return;
        destroyed = true;
        resizeObserver?.disconnect();
        container.removeEventListener('pointerdown', onPointerDown);
        container.removeEventListener('pointermove', onPointerMove);
        container.removeEventListener('pointerup', onPointerUp);
        container.removeEventListener('pointercancel', onPointerUp);
        container.removeEventListener('pointerover', onPointerOver);
        container.removeEventListener('pointerout', onPointerOut);
        container.removeEventListener('click', onClick);
        container.removeEventListener('keydown', onKeyDown);
        container.removeEventListener('wheel', onWheel);
        container.replaceChildren();
      },
    };

    render(false);
    return controller;
  }

  return { mount };
})();

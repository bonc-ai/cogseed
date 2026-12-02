import { describe, expect, it, vi } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const asset = (extra: Record<string, unknown> = {}) => ({
  id: 'rule-ppt', title: '公开演示PPT须有高设计感', statement: '必须有插画和背景。',
  scope: 'general', version: '2', activeVersion: '2', status: 'active', ...extra,
});

const modifyItem = (scan: Record<string, unknown> = {}) => ({
  id: 'scan:csp-ppt', kind: 'scan_adjustment', urgency: 'confirm',
  title: 'The template gap review finds a missing overlap rule.',
  detail: '修改：公开演示PPT须有高设计感（字段：requirement）',
  assetId: 'rule-ppt', assetIds: ['rule-ppt'], actions: ['approve', 'reject'],
  at: '2026-11-25T02:03:00Z',
  scan: {
    action: 'modify', targetKind: 'ontology', targetRecordKind: 'rule',
    targetTitle: '公开演示PPT须有高设计感', targetVersion: 2, moduleTitle: '演示模块',
    mergeIntoTitle: '', mergeIntoVersion: null,
    changes: [{ key: 'requirement', before: '必须有插画和背景。', after: '必须有插画和背景；文字不得与卡片、分隔线重叠。' }],
    createFields: [],
    reason: 'The template gap review finds a missing overlap rule.',
    evidence: { reviews: 2, conversations: 0, structural: 0 },
    ...scan,
  },
});

describe('审批·巡检提议的列表与详情', () => {
  it('列表用中文动作标题、动作决定和真实范围，不再露出英文理由', () => {
    const html = loadCognitionAssets({ inbox: [modifyItem()], assets: [asset()] }, { name: 'activity' }).render();
    expect(html).toContain('修改规则：公开演示PPT须有高设计感');
    expect(html).toContain('修改字段:要求');
    expect(html).toContain('更新规则');
    expect(html).not.toContain('The template gap review finds a missing overlap rule.');
    expect(html).not.toContain('字段：requirement');
  });

  it('宽屏详情在右栏，只讲改了什么：元信息、单列前后对照与新增处高亮', () => {
    const loaded = loadCognitionAssets({ inbox: [modifyItem()], assets: [asset()] }, { name: 'activity', inboxId: 'scan:csp-ppt' });
    const html = loaded.render();
    expect(html).toContain('class="ui-resource-card is-readonly ca-detail-card ca-activity-detail"');
    expect(html).not.toContain('ca-activity-modal-overlay');
    expect(html).not.toContain('ca-activity-list" inert');
    expect(html).toContain('<h2>修改规则：公开演示PPT须有高设计感</h2>');
    expect(html).toContain('规则 · 当前 v2');
    expect(html).toContain('本次变化');
    expect(html).toContain('修改前');
    expect(html).toContain('修改后');
    expect(html).toContain('必须有插画和背景。');
    expect(html).toContain('文字不得与卡片、分隔线重叠');
    expect(html).toContain('ca-scan-mark-add');
    expect(html).toContain('ca-scan-diff"');
    expect(html).not.toContain('ca-scan-diff-pair');
    expect(html).toContain('AI 判断依据');
    expect(html).not.toContain('（原文）');
    expect(html).toContain('任务复盘 2 条');
    expect(html).toContain('批准后更新目标资产并记录新版本');
    expect(html).not.toContain('稍后处理');
    expect(html).toContain('data-act="activity-inbox"');
    expect(html).toContain('确认');
    expect(html).toContain('ca-reject-end');
    expect(html).toContain('data-act="activity-expand"');
  });

  it('窄窗才把详情铺成覆盖层并隔离列表', () => {
    const loaded = loadCognitionAssets({ inbox: [modifyItem()], assets: [asset()] }, { name: 'activity', inboxId: 'scan:csp-ppt' }, { matchMedia: () => ({ matches: true }) });
    const html = loaded.render();
    expect(html).toContain('ca-activity-modal-overlay');
    expect(html).toContain('role="dialog" aria-modal="true"');
    expect(html).toContain('ca-activity-list" inert');
    expect(html).toContain('修改规则：公开演示PPT须有高设计感');
    expect(html).not.toContain('data-act="activity-expand"');
  });

  it('右栏可放大为大卡片，Esc 收回右栏且保留选择', async () => {
    const loaded = loadCognitionAssets({ inbox: [modifyItem()], assets: [asset()] }, { name: 'activity', inboxId: 'scan:csp-ppt' });
    expect(loaded.render()).toContain('data-act="activity-expand"');
    const action = (act: string) => ({ dataset: { act, id: '' }, disabled: false, getAttribute: () => null, setAttribute: vi.fn(), removeAttribute: vi.fn(), closest: () => null });
    await loaded.ns.activityController.handleClick(action('activity-expand'));
    const expanded = loaded.render();
    expect(expanded).toContain('ca-activity-modal-overlay');
    expect(expanded).toContain('data-act="activity-expand-close"');
    expect(expanded).toContain('is-expanded');
    expect(expanded).not.toContain('is-placeholder');
    expect(expanded).toContain('修改规则：公开演示PPT须有高设计感');
    const escape = { key: 'Escape', preventDefault: vi.fn() };
    await loaded.ns.activityController.handleKeydown(escape);
    expect(escape.preventDefault).toHaveBeenCalled();
    const collapsed = loaded.render();
    expect(collapsed).not.toContain('ca-activity-modal-overlay');
    expect(collapsed).toContain('data-act="activity-expand"');
    expect(loaded.store.route.inboxId).toBe('scan:csp-ppt');
  });

  it('新增规则直接列出完整字段并翻译取值', () => {
    const item = {
      id: 'scan:csp-create', kind: 'scan_adjustment', urgency: 'confirm',
      title: 'The conversation states a durable operational rule.', detail: '新增规则：KSTAR 启用范围',
      assetIds: [], actions: ['approve', 'reject'], at: '2026-11-20T04:00:00Z',
      scan: {
        action: 'create', targetKind: null, targetRecordKind: 'rule', targetTitle: 'KSTAR 启用范围',
        targetVersion: null, moduleTitle: '演示模块', mergeIntoTitle: '', mergeIntoVersion: null,
        changes: [],
        createFields: [
          { key: 'name', value: 'KSTAR 启用范围' },
          { key: 'module', value: '演示模块' },
          { key: 'requirement', value: '仅对会重复出现的任务开启 KSTAR。' },
          { key: 'exception', value: '一次性问答不开启' },
          { key: 'strength', value: 'suggestion' },
          { key: 'access', value: 'task' },
        ],
        reason: 'The conversation states a durable operational rule.',
        evidence: { reviews: 0, conversations: 1, structural: 0 },
      },
    };
    const html = loadCognitionAssets({ inbox: [item] }, { name: 'activity', inboxId: 'scan:csp-create' }).render();
    expect(html).toContain('新增规则：KSTAR 启用范围');
    expect(html).toContain('新增内容');
    expect(html).toContain('ca-detail-kv-row');
    expect(html).toContain('仅对会重复出现的任务开启 KSTAR。');
    expect(html).toContain('一次性问答不开启');
    expect(html).toContain('建议');
    expect(html).toContain('任务可用');
    expect(html).toContain('对话 1 段');
    expect(html).toContain('<td>—</td>');
  });

  it('移出认知说明真实后果并展示将被删除的当前内容', () => {
    const item = {
      id: 'scan:csp-rmb', kind: 'scan_adjustment', urgency: 'confirm',
      title: 'The skill duplicates another cognition entry.', detail: '移出认知：RMB 大写（删除技能副本和关联会话）',
      assetId: 'skill-rmb', assetIds: ['skill-rmb'], actions: ['approve', 'reject'], at: '2026-11-21T04:00:00Z',
      scan: {
        action: 'archive_delete', targetKind: 'skill', targetRecordKind: 'skill', targetTitle: 'RMB 大写',
        targetVersion: 3, moduleTitle: '', mergeIntoTitle: '', mergeIntoVersion: null,
        changes: [], createFields: [],
        reason: 'The skill duplicates another cognition entry.',
        evidence: { reviews: 0, conversations: 0, structural: 1 },
      },
    };
    const html = loadCognitionAssets({ inbox: [item], assets: [asset({ id: 'skill-rmb', title: 'RMB 大写', statement: '把金额转成中文大写。', version: '3', activeVersion: '3' })] }, { name: 'activity', inboxId: 'scan:csp-rmb' }).render();
    expect(html).toContain('移出认知：RMB 大写');
    expect(html).toContain('处理后果');
    expect(html).toContain('删除技能副本与关联会话');
    expect(html).toContain('把金额转成中文大写。');
    expect(html).toContain('结构检查 1 项');
  });

  it('技能提议按知识资产投影找到范围与当前版本', () => {
    const item = {
      id: 'scan:csp-skill', kind: 'scan_adjustment', urgency: 'confirm',
      title: 'The skill contract needs an extra check.', detail: '修改 SKILL.md：几何检查',
      assetId: 'ppt-visual-design', assetIds: ['ppt-visual-design'], actions: ['approve', 'reject'], at: '2026-11-20T04:00:00Z',
      scan: {
        action: 'modify', targetKind: 'skill', targetRecordKind: 'skill', targetTitle: 'ppt-visual-design',
        targetVersion: null, assetId: 'skill-ppt-visual-design', moduleTitle: '', mergeIntoTitle: '', mergeIntoVersion: null,
        changes: [{ key: 'body', before: '交付前记录几何检查。', after: '交付前记录几何、对比与重叠检查。' }],
        createFields: [], reason: 'The skill contract needs an extra check.',
        evidence: { reviews: 1, conversations: 0, structural: 0 },
      },
    };
    const html = loadCognitionAssets({
      inbox: [item],
      assets: [asset({ id: 'skill-ppt-visual-design', title: 'ppt-visual-design', scope: 'general', version: '8', activeVersion: '8', home: 'skill' })],
    }, { name: 'activity', inboxId: 'scan:csp-skill' }).render();
    expect(html).toContain('修改技能：ppt-visual-design');
    expect(html).toContain('<td>跨任务通用</td>');
    expect(html).toContain('技能 · 当前 v8');
    expect(html).toContain('ca-scan-mark-add');
  });

  it('巡检依据逐条列出被引用的复盘与对话', () => {
    const item = modifyItem({
      evidenceItems: [
        { kind: 'review', outcome: 'met_expected', attribution: 'template_gap', confidence: 0.7, title: '', turns: null, text: '几何检查抓不到文字压容器。' },
        { kind: 'conversation', outcome: '', attribution: '', confidence: null, title: 'KSTAR链路自进化与效果验证', turns: 2, text: '你觉得我该怎样发挥 KSTAR 的能力？' },
      ],
    });
    const html = loadCognitionAssets({ inbox: [item], assets: [asset()] }, { name: 'activity', inboxId: 'scan:csp-ppt' }).render();
    expect(html).toContain('巡检依据');
    expect(html).toContain('任务复盘');
    expect(html).toContain('符合预期 · 缺合适的模板 · 置信度 0.7');
    expect(html).toContain('对话');
    expect(html).toContain('KSTAR链路自进化与效果验证 · 2 条发言');
    expect(html).not.toContain('巡检依据：任务复盘 2 条');
  });

  it('没有结构化数据的老条目仍按原巡检详情渲染', () => {
    const legacy = { id: 'scan:old', kind: 'scan_adjustment', urgency: 'confirm', title: '旧建议', detail: '目标：旧规则', assetIds: [], actions: ['approve', 'reject'] };
    const html = loadCognitionAssets({ inbox: [legacy] }, { name: 'activity', inboxId: 'scan:old' }).render();
    expect(html).toContain('认知资产调整');
    expect(html).toContain('确认');
  });
});

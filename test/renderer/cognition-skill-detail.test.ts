import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

/** 认知技能页居中详情卡：真实版本、任务使用与审批入口。 */
const items = [
  {
    id: 'rmb-uppercase', title: '人民币金额转中文大写', displayTitle: '人民币金额转中文大写',
    description: '把金额转成中文大写。', version: '1', status: 'active', source: 'manual',
    reference: { id: 'ref-skill-rmb-uppercase', versionPolicy: 'current' },
    includedAt: '2026-11-11T04:28:12.877Z',
    usage: { tasks: 6, succeededTasks: 6, lastUsedAt: '2026-11-23T02:05:15.567Z', lastVersion: '1' },
    versionSummary: {
      count: 1, current: '1', lastAt: '2026-11-25T02:00:00.000Z',
      versions: [{ version: '1', at: '2026-11-25T02:00:00.000Z', operation: 'migration', canRollback: true }],
    },
  },
  {
    id: 'paused-skill', title: '已停用技能', description: '', version: '8', status: 'paused', source: 'formed',
    reference: { id: 'ref-skill-paused-skill', versionPolicy: 'pinned', targetVersion: 1 },
    includedAt: '2026-11-12T14:26:12.635Z',
    versionSummary: {
      count: 8, current: '8', lastAt: '2026-11-12T15:35:11.732Z',
      versions: [
        { version: '8', at: '2026-11-12T15:35:11.732Z', operation: 'evolution', canRollback: true, proposalId: 'seu-promoted' },
        { version: '7', at: '2026-11-12T15:34:23.414Z', operation: 'manual_edit', canRollback: true },
      ],
    },
  },
];

const proposals = [{
  id: 'seu-promoted', skillId: 'paused-skill', mode: 'patch', status: 'promoted',
  promotedVersion: '8', baseRevisionId: 'rev-7', rationale: '修复预览页面重叠',
  createdAt: '2026-11-12T15:34:52.521Z', updatedAt: '2026-11-12T15:35:11.739Z',
}, {
  id: 'seu-staged', skillId: 'rmb-uppercase', mode: 'patch', status: 'staged',
  rationale: '补充千分位金额的负例', createdAt: '2026-11-24T02:00:00.000Z',
  updatedAt: '2026-11-24T02:00:00.000Z', eval: { status: 'passed', cases: 3 },
}, {
  id: 'other-create', skillId: 'other-skill', mode: 'create', status: 'promoted',
  promotedVersion: '1', rationale: '其他技能的创建理由',
  createdAt: '2026-11-13T02:00:00.000Z', updatedAt: '2026-11-13T02:00:00.000Z',
}, {
  id: 'seu-inactive', skillId: 'paused-skill', mode: 'patch', status: 'staged',
  rationale: '旧版整包提案', createdAt: '2026-11-13T02:37:23.699Z', updatedAt: '2026-11-13T02:37:23.699Z',
  actionability: { actionable: false, reason: 'legacy_format' },
}];

function renderDetail(skillId: string): string {
  const loaded = loadCognitionAssets({
    skillHome: { loaded: true, items },
    skillEvolution: { loaded: true, items: proposals },
  }, { name: 'skill', skillId });
  const html = loaded.render();
  const start = html.indexOf('<aside class="ui-modal ca-detail-card ca-skill-modal ca-skill-detail"');
  expect(start).toBeGreaterThan(-1);
  return html.slice(start, html.indexOf('</aside>', start));
}

describe('cognition skill detail card', () => {
  it('头部之后紧跟正文壳，属性按版本与纳入两行排列', () => {
    const aside = renderDetail('rmb-uppercase');
    const [head, body] = aside.split('<div class="ca-detail-body">');
    expect(body).toBeTruthy();
    expect(head.trimEnd().endsWith('</header>')).toBe(true);
    expect(head).toContain('<header class="ca-detail-head ca-skill-modal-head">');
    expect(head).toContain('data-act="close-skill"');
    expect(head).toContain('启用');
    expect(head).toContain('手动纳入');

    expect([...body.matchAll(/class="ca-detail-kv-label">([^<]+)</g)].map((match) => match[1]))
      .toEqual(['当前版本', '纳入认知']);
    const values = [...body.matchAll(/class="ca-detail-kv-value">([^<]+)</g)].map((match) => match[1]);
    expect(values[0]).toContain('v1');
    expect(values[0]).toContain('共 1 个版本');
    expect(values[1]).toContain('2026/11/11');
    expect([...body.matchAll(/class="ca-detail-section-title">([^<]+)</g)].map((match) => match[1]))
      .toEqual(['用得怎么样', '演进记录']);
    expect(body).toContain('任务使用 6 次');
    expect(body).toContain('其中 6 次任务成功');
    expect(body).toContain('补记基线');
    expect(body).not.toContain('其他技能的创建理由');
    expect(body).toContain('data-act="skill-cognition-manage"');
  });

  it('待审批提案置顶，入口指向审批页，技能库只留管理', () => {
    const aside = renderDetail('rmb-uppercase');
    expect(aside).toContain('ca-skill-pending');
    expect(aside).toContain('补充千分位金额的负例');
    expect(aside).toContain('data-act="go-review"');
    expect(aside).not.toContain('去技能库处理待审批');
    expect(aside).toContain('data-act="skill-cognition-manage"');
  });

  it('失效的待审批提案只提示关闭，不再显示为待审批', () => {
    const aside = renderDetail('paused-skill');
    expect(aside).toContain('已失效');
    expect(aside).toContain('基于旧版本或旧格式，已无法晋升；可在审批页关闭。');
  });

  it('版本时间线用真实版本与操作，不泄露内部提案 ID', () => {
    const aside = renderDetail('paused-skill');
    expect(aside).toContain('v8');
    expect(aside).toContain('晋升');
    expect(aside).toContain('修复预览页面重叠');
    expect(aside).toContain('v7');
    expect(aside).toContain('手工修改');
    expect(aside).not.toContain('Human promotion');
    expect(aside).toContain('还没有任务使用过');
    expect(aside).toContain('data-act="skill-evolution-rollback"');
  });

  it('没有描述时不渲染空段落；停用状态仍保留在头部', () => {
    const aside = renderDetail('paused-skill');
    const [head, body] = aside.split('<div class="ca-detail-body">');
    expect(head.match(/<p class="note">/g)?.length).toBe(1);
    expect(head).toContain('已停用');
    expect(body).not.toContain('本体登记');
  });

  it('卡片复用共享资源卡外壳，弹层接管抽屉样式', () => {
    const css = readFileSync(resolve(__dirname, '../../src/renderer/modules/cognition-assets/library.css'), 'utf8');
    expect(css).toContain('.ca-skill-grid');
    expect(css).toContain('.ca-skill-card');
    expect(css).toMatch(/\.ca-skill-main\s*\{[^}]*max-width:\s*none/);
    expect(css).toMatch(/\.ca-skill-main\s*\{[^}]*margin-inline:\s*0/);
    expect(css).toMatch(/\.ca-skill-grid\s*\{[^}]*max-width:\s*none/);
    expect(css).not.toMatch(/\.ca-skill-grid\s*\{[^}]*grid-template-columns:/);
    expect(css).toMatch(/\.ca-skill-card\s*\{[^}]*min-height:\s*190px/);
    expect(css).toMatch(/\.ca-skill-card-footer\s*\{[^}]*display:\s*flex/);
    expect(css).toMatch(/\.ca-skill-card-open\s*\{[^}]*background:\s*var\(--color-accent\)/);
    expect(css).toMatch(/\.ca-skill-card-desc\s*\{[^}]*-webkit-line-clamp:\s*2/);
    expect(css).not.toMatch(/\.ca-skill-card\s*\{[^}]*border:/);
    expect(css).not.toMatch(/\.ca-skill-card\s*\{[^}]*background:/);
    expect(css).toMatch(/\.ca-skill-modal\s*\{[^}]*width:\s*min\(900px/);
    expect(css).toMatch(/\.ca-skill-modal\s*\{[^}]*max-height:\s*min\(880px/);
    expect(css).toContain(':has(.ca-skill-modal-overlay)');
    expect(css).not.toContain('.ca-skill-detail.is-drawer-open');
    for (const rule of css.matchAll(/#ca-root \.ca-app \.ca-skill-detail(?:\.is-drawer-open)? \{[^}]*\}/g)) {
      expect(rule[0]).not.toMatch(/[^-]padding:/);
    }
  });
});

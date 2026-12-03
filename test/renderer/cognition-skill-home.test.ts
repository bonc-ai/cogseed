import { describe, expect, it } from 'vitest';
import { loadCognitionAssets } from './helpers/cognition-renderer';

const items = [
  {
    id: 'rmb-uppercase', title: '人民币金额转中文大写', description: '把金额转成中文大写。',
    version: '', status: 'active', source: 'manual',
    reference: { id: 'ref-skill-rmb-uppercase', versionPolicy: 'current' },
  },
  {
    id: 'ppt-visual-design', title: 'PPT visual design', description: '检查版面几何与对比度。',
    version: '8', status: 'active', source: 'formed',
    reference: { id: 'ref-skill-ppt-visual-design', versionPolicy: 'current' },
  },
];

function render(skillId = ''): string {
  const loaded = loadCognitionAssets({
    skillHome: { loaded: true, items },
    skillEvolution: {
      loaded: true,
      items: [{
        id: 'proposal-ppt', skillId: 'ppt-visual-design', mode: 'modify', status: 'staged',
        createdAt: '2026-11-13T10:37:00.000Z', updatedAt: '2026-11-13T10:37:00.000Z',
        rationale: '补充交付前核对条件',
      }, {
        id: 'proposal-create', skillId: 'new-skill', mode: 'create', status: 'staged',
        createdAt: '2026-11-13T11:37:00.000Z', updatedAt: '2026-11-13T11:37:00.000Z',
        title: '待创建技能', rationale: '从成功任务提炼',
      }],
    },
  }, { name: 'skill', skillId });
  return loaded.render();
}

describe('cognition skill home cards', () => {
  it('renders included skills through the shared resource grid and card shells', () => {
    const html = render();
    expect(html).toContain('class="ui-resource-grid ca-skill-grid"');
    expect(html.match(/class="ui-resource-card ca-skill-card/g)).toHaveLength(2);
    expect(html).toContain('data-act="open-skill"');
    expect(html).toContain('data-id="rmb-uppercase"');
    expect(html).not.toContain('ca-skill-table');
  });

  it('shows only version and latest evolution as card facts', () => {
    const html = render();
    expect(html).toContain('当前版本');
    expect(html).toContain('最近演进');
    expect(html).toContain('待审批');
    expect(html).not.toContain('本体登记');
    expect(html).not.toContain('本体已登记');
    expect(html).not.toContain('待确认');
  });

  it('routes pending work to the approval page instead of a local summary filter', () => {
    const html = render();
    expect(html).toContain('data-act="go-review"');
    expect(html).toContain('去审批');
    expect(html).not.toContain('ca-skill-overview');
    expect(html).not.toContain('data-act="skill-evolution-confirm"');
    expect(html).not.toContain('data-act="skill-evolution-promote"');
  });

  it('uses the compact skill-library card composition', () => {
    const html = render();
    expect(html).toContain('ca-skill-card-footer');
    expect(html).toContain('ca-skill-card-open');
    expect(html).not.toContain('ca-skill-card-stats');
  });

  it('does not expose a create action on the cognition skill page', () => {
    const html = render();
    expect(html).not.toContain('data-act="skill-cognition-new"');
    expect(html).not.toContain('新建认知技能');
  });

  it('opens the selected skill in the centered modal card shell', () => {
    const html = render('ppt-visual-design');
    expect(html).toContain('ca-skill-modal-overlay');
    expect(html).toContain('ui-modal ca-detail-card ca-skill-modal ca-skill-detail');
    expect(html).toContain('data-act="close-skill"');
    expect(html).toContain('data-act="skill-cognition-manage"');
  });
});

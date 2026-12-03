import { describe, expect, it } from 'vitest';
import { renderCognition } from './helpers/cognition-renderer';
import { groupCognitionInbox } from '../../src/main/features/cognition/candidate-inbox';

const blocked = {
  id: 'evolution-blocked:kev-x',
  kind: 'evolution_blocked',
  urgency: 'confirm',
  title: '整理 KSTAR 文档',
  detail: '缺少复盘，无法演进',
  actions: [],
};
const state = () => ({ inbox: [blocked], inboxGroups: groupCognitionInbox([blocked] as never) });

describe('inbox evolution blocked rendering', () => {
  it('surfaces the blocked card in the attention list with a count', () => {
    const html = renderCognition({ name: 'activity' }, state());
    expect(html).toContain('整理 KSTAR 文档');
    expect(html).toContain('演进受阻');
    expect(html).toContain('需要关注 1');
  });

  it('renders a read-only detail with the failure reason and no resolve buttons', () => {
    const html = renderCognition({ name: 'activity', inboxId: blocked.id }, state());
    expect(html).toContain('缺少复盘，无法演进');
    expect(html).toContain('只读提醒');
    expect(html).not.toContain('data-act="activity-inbox"');
  });
});
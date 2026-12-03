import { describe, expect, it } from 'vitest';
import { composeAssetContextBlock } from '../../../../src/main/features/recall/prompt-injection';

describe('composeAssetContextBlock', () => {
  it('keeps the task-confirmed pointer block unchanged when no rules are attached', () => {
    const block = composeAssetContextBlock({ pointers: '- 测试资产 (aa-asset v1)' });
    expect(block.match(/<asset-context>/g)).toHaveLength(1);
    expect(block.match(/<\/asset-context>/g)).toHaveLength(1);
    expect(block).toContain('### Task-confirmed knowledge pointers');
    expect(block).toContain('- 测试资产 (aa-asset v1)');
    expect(block).not.toContain('### Applicable stored rules');
    expect(block).not.toContain('### Durable profile');
  });

  it('renders applicable rule pointers as their own subsection inside the single context block', () => {
    const block = composeAssetContextBlock({
      rulePointers: '- 工作量统计口径 (recordId: workload-rule; module: workload-metrics-module; applies_when: 一切工作量与工时统计)',
    });
    expect(block.match(/<asset-context>/g)).toHaveLength(1);
    expect(block).toContain('### Applicable stored rules (not read yet)');
    expect(block).toContain('Full text is NOT included here');
    expect(block).toContain('recordId: workload-rule');
    expect(block).not.toContain('### Task-confirmed knowledge pointers');
    expect(block).not.toContain('### Durable profile');
  });

  it('orders pointers, rules and profile without duplicating headers or the wrapper', () => {
    const block = composeAssetContextBlock({
      pointers: '- 测试资产 (aa-asset v1)',
      rulePointers: '- 工作量统计口径 (recordId: workload-rule; module: workload-metrics-module)',
      profile: '- 背景记忆',
    });
    const pointers = block.indexOf('### Task-confirmed knowledge pointers');
    const rules = block.indexOf('### Applicable stored rules (not read yet)');
    const profile = block.indexOf('### Durable profile');
    expect(pointers).toBeGreaterThan(-1);
    expect(rules).toBeGreaterThan(pointers);
    expect(profile).toBeGreaterThan(rules);
    for (const heading of ['### Task-confirmed knowledge pointers', '### Applicable stored rules (not read yet)', '### Durable profile']) {
      expect(block.split(heading)).toHaveLength(2);
    }
    expect(block.match(/<asset-context>/g)).toHaveLength(1);
  });

  it('renders semantic rule candidates as a separate unconfirmed subsection', () => {
    const block = composeAssetContextBlock({
      rulePointers: '- 工作量统计口径 (recordId: workload-rule; module: workload-metrics-module)',
      semanticRulePointers: '- 收口规则 (recordId: semantic-rule; module: semantic-module)',
    });
    expect(block.match(/<asset-context>/g)).toHaveLength(1);
    expect(block).toContain('### Applicable stored rules (not read yet)');
    expect(block).toContain('### Possibly relevant stored rules (semantic candidates, not confirmed)');
    expect(block).toContain('NOT confirmed applicability');
    expect(block).toContain('recordId: semantic-rule');
    const rules = block.indexOf('### Applicable stored rules (not read yet)');
    const semantic = block.indexOf('### Possibly relevant stored rules (semantic candidates, not confirmed)');
    expect(semantic).toBeGreaterThan(rules);
  });

  it('returns an empty string when every part is empty', () => {
    expect(composeAssetContextBlock({})).toBe('');
    expect(composeAssetContextBlock({ pointers: '', rulePointers: '', semanticRulePointers: '', profile: '' })).toBe('');
  });
});

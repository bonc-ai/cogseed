import { describe, expect, it } from 'vitest';
import { displayTitle } from '../../../src/main/util/display-title';

describe('displayTitle', () => {
  it('omits generic runtime placeholders', () => {
    expect(displayTitle('Conversation task')).toBeUndefined();
    expect(displayTitle('  # Agent turn')).toBeUndefined();
  });

  it('redacts secrets and paths while keeping a bounded title', () => {
    expect(displayTitle('Release Bearer real-token /Users/alice/private'))
      .toBe('Release [redacted] <path>');
    expect(displayTitle('a'.repeat(90))).toBe(`${'a'.repeat(79)}…`);
  });

  it('uses only the first non-empty line after markdown decoration', () => {
    expect(displayTitle('\n## 研究日报\n第二行内容')).toBe('研究日报');
  });
});

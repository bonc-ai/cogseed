import { describe, expect, it } from 'vitest';
import { stripTrailingOrphanToolMarkup } from '../src/agent/runner.js';

describe('stripTrailingOrphanToolMarkup', () => {
  it('strips stray trailing closing tool tags such as </parameter>', () => {
    const input = '以后所有进度会都按新版本走。\n\n</parameter>';
    expect(stripTrailingOrphanToolMarkup(input)).toBe('以后所有进度会都按新版本走。');
  });

  it('strips stacked trailing closing tool tags', () => {
    const input = '处理完成。\n</parameter>\n</invoke>\n</function_calls>  ';
    expect(stripTrailingOrphanToolMarkup(input)).toBe('处理完成。');
  });

  it('leaves normal prose and closed code blocks untouched', () => {
    const normal = '这是普通回复，不含异常标签。';
    expect(stripTrailingOrphanToolMarkup(normal)).toBe(normal);

    const unclosedFence = '示例：\n```xml\n</parameter>';
    expect(stripTrailingOrphanToolMarkup(unclosedFence)).toBe(unclosedFence);
  });
});

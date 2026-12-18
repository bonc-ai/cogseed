/** 自动提取的系统提示词规则由 closed-loop-capture.test.ts 在实际提取调用处验证。 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('提取提示词文件边界', () => {
  it('手动草稿模块和专属提示词已删除，现役夜间提示词保留', () => {
    expect(fs.existsSync(path.join(__dirname, '../../../src/main/features/cognition/capture-draft.ts'))).toBe(false);
    expect(fs.existsSync(path.join(__dirname, '../../../src/main/prompts/cognition_capture.md'))).toBe(false);
    expect(fs.existsSync(path.join(__dirname, '../../../src/main/prompts/cognition_capture_value.md'))).toBe(true);
  });
});

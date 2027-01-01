import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('候选转本体新写入口退役', () => {
  it('候选交接写服务已删除且IPC不再注册两个写入口', () => {
    expect(existsSync(resolve(__dirname, '../../../src/main/features/cognition/ontology/candidate-handoff.ts'))).toBe(false);
    const ipc = readFileSync(resolve(__dirname, '../../../src/main/ipc/cognition.ts'), 'utf8');
    expect(ipc).not.toContain('cognition.ontology.candidate.commit');
    expect(ipc).not.toContain('cognition.ontology.candidate.complete');
  });
  it('旧版候选与本体页面已物理移除，新前端不含退役写入通道', () => {
    expect(existsSync(resolve(__dirname, '../../../src/renderer/modules/cognition-assets/review-candidate.js'))).toBe(false);
    expect(existsSync(resolve(__dirname, '../../../src/renderer/modules/cognition-ontology.js'))).toBe(false);
    const growth = readFileSync(resolve(__dirname, '../../../src/renderer-next/src/components/CognitionGrowth.tsx'), 'utf8');
    expect(growth).not.toContain('cognition.ontology.candidate.commit');
    expect(growth).not.toContain('cognition.ontology.candidate.complete');
  });
});

/** KSTAR 知识 pin 只能来自认知技能：技能库里的工具技能是能力，不是知识底座。 */
import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

const ROOT = path.resolve(__dirname, '../..');
const bus = fs.readFileSync(path.join(ROOT, 'src/main/features/group_chat/bus.ts'), 'utf8');

describe('KSTAR 知识 pin 来源守卫', () => {
  it('预测快照的技能 pin 只读 cognition_owned 的技能子集', () => {
    const start = bus.indexOf('async function _kstarForecastProvenance');
    expect(start).toBeGreaterThan(-1);
    const end = bus.indexOf('async function buildCommanderExtraTools', start);
    expect(end).toBeGreaterThan(start);
    const body = bus.slice(start, end);
    expect(body).toContain('listCognitionSkillsForUser');
    expect(body).not.toContain('listSkillsForUser(');
  });
});

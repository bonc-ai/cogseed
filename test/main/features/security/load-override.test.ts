/**
 * 事后人工放行（技能级、有到期日）。
 *
 * 为什么单独一组：这是唯一一条能让「已被拒的技能」重新进入对话上下文的路径，
 * 所以它必须回答两个问题——
 *   1. 放行有到期日吗？（到期必须重新拦截，否则「临时豁免」等于永久白名单）
 *   2. 放行会改写判定吗？（不会：回执仍然记录 blocked，发现项照旧全部展示）
 *
 * 与逐条「接受风险」分开是因为那条通道对 critical/high 是关闭的：让用户逐条
 * 消音高危发现，发现本身就会变成噪声。这里只承认「这个人看过并选择继续」。
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let TMP = '';
const UID = 'u-load-override';

vi.mock('../../../../src/main/paths', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/main/paths')>();
  return {
    ...actual,
    userLocalRoot: (uid: string) => path.join(TMP, uid, 'local'),
    userMarketplaceSkillDir: (uid: string, id: string) =>
      path.join(TMP, uid, 'local', 'marketplace', 'skills', id),
    userSkillsDir: (uid: string) => path.join(TMP, uid, 'cloud', 'skills'),
  };
});

const { readReceipt, writeReceipt } = await import('../../../../src/main/features/skill_trust');
const { grantLoadOverride, revokeLoadOverride, overrideIsActive, isSkillTrustedForLoadDeep } =
  await import('../../../../src/main/features/skill_reverify');

function seedBlockedReceipt(skillId: string): void {
  writeReceipt(UID, skillId, {
    payloadHash: 'deadbeef'.repeat(8),
    decision: 'blocked',
    violationCount: 3,
    scanner: 'deep',
    verdictSource: 'deep',
    securityScore: 25,
  });
}

describe('security: 事后人工放行', () => {
  beforeEach(() => {
    TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'load-override-'));
  });
  afterEach(() => {
    fs.rmSync(TMP, { recursive: true, force: true });
    vi.useRealTimers();
  });

  it('到期即失效 —— 放行不是永久白名单', () => {
    const at = 1_700_000_000_000;
    expect(overrideIsActive({ expiresAt: at + 1000 }, at)).toBe(true);
    expect(overrideIsActive({ expiresAt: at }, at)).toBe(false);
    expect(overrideIsActive({ expiresAt: at - 1 }, at)).toBe(false);
  });

  it('安装期放行没有到期日时保持有效（历史形态不能被读成已过期）', () => {
    expect(overrideIsActive({}, Date.now())).toBe(true);
    expect(overrideIsActive(undefined)).toBe(false);
  });

  it('拒绝理由过短或天数越界时不写回执', () => {
    seedBlockedReceipt('short-reason');
    expect(grantLoadOverride(UID, 'short-reason', { reason: '嗯', days: 7 }).ok).toBe(false);
    expect(grantLoadOverride(UID, 'short-reason', { reason: '确认是误报', days: 0 }).ok).toBe(false);
    expect(grantLoadOverride(UID, 'short-reason', { reason: '确认是误报', days: 400 }).ok).toBe(false);
    expect(readReceipt(UID, 'short-reason')?.userOverride).toBeUndefined();
  });

  it('放行写入到期日与理由，但不改写判定', () => {
    seedBlockedReceipt('grantable');
    const before = readReceipt(UID, 'grantable')!;
    const res = grantLoadOverride(UID, 'grantable', { reason: '官方方法包讲解门禁，属误报', days: 7 });
    expect(res.ok).toBe(true);

    const after = readReceipt(UID, 'grantable')!;
    expect(after.decision).toBe('blocked'); // 判定不得被放行改写
    expect(after.violationCount).toBe(before.violationCount);
    expect(after.userOverride?.reason).toContain('误报');
    expect(after.userOverride?.expiresAt).toBeGreaterThan(Date.now());
  });

  it('没有回执或判定本来不是 blocked 时拒绝放行', () => {
    expect(grantLoadOverride(UID, 'missing', { reason: '确认是误报', days: 3 }).ok).toBe(false);
    writeReceipt(UID, 'passing', {
      payloadHash: 'feedface'.repeat(8), decision: 'pass', violationCount: 0,
    });
    expect(grantLoadOverride(UID, 'passing', { reason: '确认是误报', days: 3 }).ok).toBe(false);
  });

  it('撤销后回执回到被拒状态', () => {
    seedBlockedReceipt('revokable');
    grantLoadOverride(UID, 'revokable', { reason: '确认是误报', days: 7 });
    expect(readReceipt(UID, 'revokable')?.userOverride).toBeDefined();

    expect(revokeLoadOverride(UID, 'revokable').ok).toBe(true);
    expect(readReceipt(UID, 'revokable')?.userOverride).toBeUndefined();
  });

  it('放行过期后加载闸门重新拒绝该技能', async () => {
    // 技能目录必须存在，`isSkillTrustedForLoadDeep` 才会走到回执判定。
    const dir = path.join(TMP, UID, 'local', 'marketplace', 'skills', 'expiring');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: expiring\ndescription: x\n---\n正文\n');
    seedBlockedReceipt('expiring');
    // 回执必须与磁盘内容匹配，否则会先判 stale 而不是看放行。
    const { skillPayloadHash } = await import('../../../../src/main/features/skill_trust');
    writeReceipt(UID, 'expiring', {
      payloadHash: skillPayloadHash(dir),
      decision: 'blocked',
      violationCount: 1,
      scanner: 'deep',
      verdictSource: 'deep',
    });

    grantLoadOverride(UID, 'expiring', { reason: '确认是误报', days: 1 });
    expect((await isSkillTrustedForLoadDeep(UID, 'expiring')).trusted).toBe(true);

    // 把放行改成 1 毫秒前到期：闸门必须重新拒绝。
    const active = readReceipt(UID, 'expiring')!;
    writeReceipt(UID, 'expiring', {
      ...active,
      userOverride: { ...active.userOverride!, expiresAt: Date.now() - 1 },
    });
    expect((await isSkillTrustedForLoadDeep(UID, 'expiring')).trusted).toBe(false);
  });
});

/**
 * 市场技能「转为认知技能」入口：先确认后果（FR-054），确认后调 skills.forkToCustom
 * 并刷新列表；取消或后端失败不动列表。原件保留由后端保证。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { describe, expect, it } from 'vitest';

const source = fs.readFileSync(path.join(__dirname, '../../src/renderer/modules/skills.js'), 'utf8');

function load(confirmResult: boolean, invokeOk = true) {
  const calls: Array<{ channel: string; payload: any }> = [];
  const alerts: string[] = [];
  const window: any = {
    addEventListener() {}, removeEventListener() {},
    cogseed: {
      invoke: async (channel: string, payload: any) => {
        calls.push({ channel, payload });
        return invokeOk ? { ok: true, result: { name: 'invoice-my-version' } } : { ok: false };
      },
    },
  };
  window.window = window;
  const context: any = {
    window, console, setTimeout, clearTimeout, calls, refreshCount: 0,
    document: { getElementById: () => null, querySelectorAll: () => [], addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {} },
    createLogger: () => ({ warn() {}, error() {}, info() {} }),
    t: (key: string) => key,
    escapeHtml: (v: string) => String(v),
    uiAlert: async (m: string) => { alerts.push(m); },
    uiConfirm: async () => confirmResult,
    uiToast: () => {},
    loadSkills: async () => { context.refreshCount += 1; },
  };
  vm.createContext(context);
  vm.runInContext(source, context, { filename: 'skills.js' });
  // skills.js 自带 loadSkills 声明会遮蔽上下文同名函数；加载后重绑以观测刷新调用。
  vm.runInContext('loadSkills = async () => { refreshCount += 1; }', context);
  return { ctx: context, calls, alerts };
}

describe('市场技能转为认知技能', () => {
  it('取消确认：不调用 fork 通道，不刷新', async () => {
    const harness = load(false);
    expect(await vm.runInContext('_forkSkillToCognition', harness.ctx)('marketplace', 'a1b2c3d4e5f6')).toBe(false);
    expect(harness.calls.some((c) => c.channel === 'skills.forkToCustom')).toBe(false);
    expect(harness.ctx.refreshCount).toBe(0);
  });

  it('确认：调 fork 通道带 confirmed 与来源并刷新列表', async () => {
    const harness = load(true);
    expect(await vm.runInContext('_forkSkillToCognition', harness.ctx)('marketplace', 'a1b2c3d4e5f6')).toBe(true);
    expect(harness.calls).toContainEqual({ channel: 'skills.forkToCustom', payload: { contentId: 'a1b2c3d4e5f6', confirmed: true, source: 'marketplace' } });
    expect(harness.ctx.refreshCount).toBe(1);
  });

  it('系统自带技能：fork 通道带 source=system（走系统转换路径）', async () => {
    const harness = load(true);
    expect(await vm.runInContext('_forkSkillToCognition', harness.ctx)('system', 'expense-protocol')).toBe(true);
    expect(harness.calls).toContainEqual({ channel: 'skills.forkToCustom', payload: { contentId: 'expense-protocol', confirmed: true, source: 'system' } });
  });

  it('后端失败：提示失败，不刷新', async () => {
    const harness = load(true, false);
    expect(await vm.runInContext('_forkSkillToCognition', harness.ctx)('marketplace', 'a1b2c3d4e5f6')).toBe(false);
    expect(harness.alerts).toContain('skills.fork_failed');
    expect(harness.ctx.refreshCount).toBe(0);
  });
});
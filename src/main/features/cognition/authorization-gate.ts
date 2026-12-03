/**
 * 结晶授权门：按写路径分档，而不是按域或风险分档。
 *
 * 同步任务写（用户明确指令触发的本体/SKILL 修改）执行中即时保存；
 * KSTAR 复盘取证后的内容/结构草稿均保留人工确认；
 * 其余异步回流一律进认知资产审批，不自动晋升。
 *
 * 这是决策层，不是交互层：调用方拿到 level 后复用既有审批清单，
 * 不另造弹窗/并行审批。
 */
import type { CapabilityDomain } from './capability-router';

export type CrystallizationGateLevel = 'auto' | 'confirm' | 'blocked';

export interface CrystallizationGateInput {
  domain: CapabilityDomain;
  risk?: 'low' | 'medium' | 'high';
  origin?: string;
  hasEvidence?: boolean;
  userInstruction?: boolean;
  /** KSTAR 复盘取证：card/review/episode 已由来源证明核验。 */
  kstarAttested?: boolean;
  /** 含 module/definition/reference 的计划；必须一次人工确认。 */
  structural?: boolean;
}

export interface CrystallizationGateDecision {
  level: CrystallizationGateLevel;
  reason: string;
}

export function decideCrystallizationGate(input: CrystallizationGateInput): CrystallizationGateDecision {
  const risk = input.risk ?? 'medium';
  // 同步任务写：本人明确指令触发的本体/SKILL 修改，执行中即时保存。
  if (input.userInstruction === true) {
    return { level: 'auto', reason: '任务动作写，执行中即时保存' };
  }
  if (input.kstarAttested === true) {
    if (risk === 'high' && !input.hasEvidence) {
      return { level: 'blocked', reason: 'KSTAR 高风险且无可核验证据' };
    }
    return { level: 'confirm', reason: 'KSTAR 草稿需要人工确认；来源证明不授权永久写入' };
  }
  if (risk === 'high' && !input.hasEvidence) {
    return { level: 'blocked', reason: '高风险且无可核验证据' };
  }
  // 异步回流：候选统一进认知资产审批，不再按低风险自动晋升。
  return { level: 'confirm', reason: '异步回流候选进入认知资产审批' };
}

/**
 * 家别名层：7 家 → 2 家（ontology / skill）的唯一换算点。
 *
 * 旧数据（持久化 homes、objects、delta、routing rules）仍可能带旧 home id；
 * 读侧经本层归一，写侧只接受两家。退役 home（task_local/experience）的
 * 存量只读保留，不静默删除、不再参与判定。
 */
import type { ContentHome, LegacyContentHome } from './types';

export const RETIRED_HOME_IDS = ['task_local', 'experience'] as const;

export const LEGACY_HOME_ALIASES: Readonly<Record<LegacyContentHome, ContentHome | 'retired'>> = {
  cognition: 'ontology',
  personal_fact: 'ontology',
  rule: 'ontology',
  template: 'skill',
  method: 'skill',
  experience: 'retired',
  task_local: 'retired',
};

export type HomeResolution = ContentHome | 'retired' | undefined;

export function isCanonicalHome(home: unknown): home is ContentHome {
  return home === 'ontology' || home === 'skill';
}

export function isLegacyHome(home: unknown): home is LegacyContentHome {
  return typeof home === 'string' && Object.hasOwn(LEGACY_HOME_ALIASES, home);
}

export function isRetiredHome(home: unknown): boolean {
  return typeof home === 'string' && (RETIRED_HOME_IDS as readonly string[]).includes(home);
}

/** 旧 id → 新 id；退役 → 'retired'；未知自定义家 → undefined。 */
export function resolveHome(home: unknown): HomeResolution {
  if (isCanonicalHome(home)) return home;
  if (isLegacyHome(home)) return LEGACY_HOME_ALIASES[home];
  return undefined;
}

/** 只取可写的两家；退役/未知返回 null。 */
export function canonicalHomeOrNull(home: unknown): ContentHome | null {
  const resolved = resolveHome(home);
  return resolved === 'ontology' || resolved === 'skill' ? resolved : null;
}

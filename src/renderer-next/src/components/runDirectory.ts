// SPDX-FileCopyrightText: 2026 CogSeed contributors
// SPDX-License-Identifier: MIT

import type { RunCenterAgentRegistry } from '../api/runCenter';

type Agent = RunCenterAgentRegistry['agents'][number];
type Runtime = RunCenterAgentRegistry['runtimes'][number];
type Item = (Agent | Runtime) & { agentId?: string; runtimeId?: string };
type Group = { key: string; displayName: string; entries: Agent[]; runtimes: Runtime[] };
type State = Pick<Agent, 'dispatchable' | 'health' | 'stats'>;
export const filters = ['all', 'available', 'busy', 'attention', 'offline'] as const;
export type Filter = typeof filters[number];

const EXECUTOR_NAMES: Readonly<Record<string, string>> = Object.freeze({
  claude: 'Claude', codex: 'Codex', openclaw: 'OpenClaw', opencode: 'OpenCode',
  hermes: 'Hermes', workbuddy: 'WorkBuddy', gemini: 'Gemini', aider: 'Aider',
});

function groupKey(value?: string) {
  return String(value || '').trim().toLocaleLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

function executorCli(item: Item) {
  const runtimeKind = String(item?.runtimeKind || '').trim().toLocaleLowerCase();
  const runtimeMatch = runtimeKind.match(/^(?:cli|p3394-gateway):([a-z0-9_-]+)$/);
  if (runtimeMatch) return runtimeMatch[1];
  if (item?.sourceKind === 'local-cli' && /^[a-z0-9_-]+$/.test(runtimeKind)) return runtimeKind;
  const runtimeId = String(item?.runtimeId || '').trim().toLocaleLowerCase();
  const idMatch = runtimeId.match(/^local-cli:([a-z0-9_-]+)$/);
  if (idMatch) return idMatch[1];
  const agentId = groupKey(item?.agentId);
  if (Object.prototype.hasOwnProperty.call(EXECUTOR_NAMES, agentId)) return agentId;
  const displayName = groupKey(item?.displayName);
  return Object.prototype.hasOwnProperty.call(EXECUTOR_NAMES, displayName) ? displayName : '';
}

function executorKey(item: Item) {
  const cli = executorCli(item);
  if (cli) return `cli:${cli}`;
  if (item?.agentId) return `agent:${item.agentId}`;
  if (item?.runtimeId) return `runtime:${item.runtimeId}`;
  return `unknown:${groupKey(item?.displayName) || 'executor'}`;
}

function aggregateHealth(items: Item[]) {
  const values = items.map((item) => item.health || 'unknown');
  for (const value of ['error', 'busy', 'ready', 'unsupported', 'offline', 'disabled']) {
    if (values.includes(value)) return value;
  }
  return 'unknown';
}

function aggregateStats(items: Agent[]) {
  return items.reduce((sum, item) => ({
    active: sum.active + Number(item.stats?.active || 0),
    completed: sum.completed + Number(item.stats?.completed || 0),
    failed: sum.failed + Number(item.stats?.failed || 0),
  }), { active: 0, completed: 0, failed: 0 });
}

function matchesState(item: State, filter: Filter) {
  if (filter === 'available') return item.dispatchable === true;
  if (filter === 'busy') return item.health === 'busy' || Number(item.stats?.active || 0) > 0;
  if (filter === 'attention') return item.health === 'error' || Number(item.stats?.failed || 0) > 0;
  if (filter === 'offline') return item.dispatchable !== true;
  return true;
}

function matchesQuery(item: Item, query: string) {
  if (!query) return true;
  return [item.displayName, item.agentId, item.runtimeId, item.sourceKind, item.runtimeKind]
    .filter(Boolean)
    .some((value) => String(value).toLocaleLowerCase().includes(query));
}

export function buildDirectory({ agents, runtimes }: RunCenterAgentRegistry, query = '', filter: Filter = 'all') {
  const nativeAll = agents.filter((agent) => agent.sourceKind === 'cogseed');
  const externalAll = agents.filter((agent) => agent.sourceKind !== 'cogseed');
  const groups = new Map<string, Group>();
  for (const agent of externalAll) {
    const key = executorKey(agent);
    const group: Group = groups.get(key) || { key, displayName: agent.displayName || agent.agentId, entries: [], runtimes: [] };
    group.entries.push(agent);
    groups.set(key, group);
  }
  for (const runtime of runtimes) {
    const key = executorKey(runtime);
    const group: Group = groups.get(key) || { key, displayName: runtime.displayName || runtime.runtimeKind || runtime.runtimeId, entries: [], runtimes: [] };
    group.runtimes.push(runtime);
    groups.set(key, group);
  }
  const normalizedQuery = String(query || '').trim().toLocaleLowerCase();
  const nativeAgents = nativeAll.filter((agent) => matchesQuery(agent, normalizedQuery) && matchesState(agent, filter));
  const externalExecutorsAll = [...groups.values()].map((group) => {
    const items = [...group.entries, ...group.runtimes];
    const runtime = group.runtimes.find((item) => item.sourceKind === 'local-cli') || group.runtimes[0];
    const stats = aggregateStats(group.entries);
    const installed = items.some((item) => item.installed === true);
    const dispatchable = items.some((item) => item.dispatchable === true);
    const current = group.entries.find((item) => item.currentTaskId)
      || group.entries[0];
    return {
      ...group,
      cli: executorCli(runtime || group.entries[0]),
      displayName: EXECUTOR_NAMES[executorCli(runtime || group.entries[0])] || group.displayName,
      stats,
      health: aggregateHealth(items),
      installed,
      dispatchable,
      currentTaskId: current?.currentTaskId,
      latest: items.map((item) => item.lastActiveAt).filter(Boolean).sort().at(-1),
    };
  });
  const externalExecutors = externalExecutorsAll.filter((group) => {
    const queryMatch = !normalizedQuery || [group.displayName, ...group.entries.flatMap((item) => [item.agentId, item.sourceKind, item.runtimeKind]), ...group.runtimes.flatMap((item) => [item.runtimeId, item.sourceKind, item.runtimeKind])]
      .filter(Boolean).some((value) => String(value).toLocaleLowerCase().includes(normalizedQuery));
    return queryMatch && matchesState(group, filter);
  });
  const allStats = aggregateStats(agents);
  return {
    nativeAgents,
    externalExecutors,
    counts: {
      native: nativeAll.length,
      external: externalExecutorsAll.length,
      busy: allStats.active,
      attention: allStats.failed,
    },
  };
}

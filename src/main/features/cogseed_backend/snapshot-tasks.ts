import type { CogSeedTaskRecord } from './types';

/** Walk only already-authorized tasks, preserving persisted sibling order.
 * A damaged parent cycle must neither duplicate cards nor recurse forever. */
export function relatedSnapshotTasks(
  tasks: readonly CogSeedTaskRecord[], selected: CogSeedTaskRecord, bySession: boolean,
): CogSeedTaskRecord[] {
  const index = new Map<string, CogSeedTaskRecord>();
  const children = new Map<string, CogSeedTaskRecord[]>();
  const stack: CogSeedTaskRecord[] = [];
  for (const task of tasks) {
    if (task.ownerId !== selected.ownerId || task.conversationId !== selected.conversationId
      || (task.archivedAt && task.taskId !== selected.taskId)) continue;
    index.set(task.taskId, task);
    if (bySession && task.sessionId === selected.sessionId) stack.push(task);
    if (!task.parentTaskId) continue;
    const siblings = children.get(task.parentTaskId) ?? [];
    siblings.push(task);
    children.set(task.parentTaskId, siblings);
  }
  if (bySession) {
    stack.reverse();
  } else {
    let root = selected;
    const ancestors = new Set<string>();
    while (root.parentTaskId && !ancestors.has(root.parentTaskId)) {
      ancestors.add(root.parentTaskId);
      const parent = index.get(root.parentTaskId);
      if (!parent) break;
      root = parent;
    }
    stack.push(root);
  }

  const seen = new Set<string>();
  const related: CogSeedTaskRecord[] = [];
  while (stack.length) {
    const task = stack.pop()!;
    if (seen.has(task.taskId)) continue;
    seen.add(task.taskId);
    related.push(task);
    const descendants = children.get(task.taskId);
    if (!descendants) continue;
    for (let i = descendants.length - 1; i >= 0; i--) stack.push(descendants[i]);
  }
  return related;
}

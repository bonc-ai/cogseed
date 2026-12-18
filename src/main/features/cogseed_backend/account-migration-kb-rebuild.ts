/**
 * Rebuild derived KB indexes for an isolated migrated target through the
 * existing local index owners. This is intentionally separate from the file
 * migration: vectors/search rows are derived state and are never copied.
 */
export interface KbRebuildSpaceResult {
  spaceId: string;
  total: number;
  ready: number;
  pending: number;
  failed: number;
}

export interface KbRebuildResult {
  personal: { total: number; ready: number; pending: number; failed: number; paths: string[] };
  spaces: KbRebuildSpaceResult[];
}

export async function rebuildMigratedKbIndexes(userId: string): Promise<KbRebuildResult> {
  if (!/^[A-Za-z0-9_-]+$/.test(userId)) throw new Error('invalid migration user id');
  const kbIndexer = await import('../kb_indexer');
  const kbVector = await import('../kb_vector');
  const projectIndexer = await import('../project_library_indexer');
  const spaces = await import('../spaces');

  await kbIndexer.reconcile(userId);
  await kbIndexer.drain(userId);
  const personalRows = kbVector.listFiles(userId);
  const personalStatus = kbVector.statusSummary(userId);
  const spaceRows = await spaces.listSpaces(userId);
  const spaceResults: KbRebuildSpaceResult[] = [];
  for (const space of spaceRows) {
    await projectIndexer.reconcile(userId, space.space_id);
    await projectIndexer.drain(userId);
    const status = projectIndexer.statusSummary(userId, space.space_id);
    spaceResults.push({ spaceId: space.space_id, ...status });
  }
  return {
    personal: { ...personalStatus, paths: personalRows.map(row => row.rel_path).sort() },
    spaces: spaceResults.sort((left, right) => left.spaceId.localeCompare(right.spaceId)),
  };
}

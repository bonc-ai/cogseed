import * as fs from 'node:fs/promises';

import { assertCogSeedCoordinationId, assertCogSeedTaskId, cogseedCoordinationFile } from './paths';
import type { CogSeedCoordinationRecord } from './types';

function isMissing(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT');
}

export async function readCogSeedCoordination(
  userId: string,
  id: string,
): Promise<CogSeedCoordinationRecord | null> {
  try {
    const value = JSON.parse(await fs.readFile(cogseedCoordinationFile(userId, id), 'utf8')) as CogSeedCoordinationRecord;
    if (value.ownerId !== userId || value.coordinationId !== id) throw new Error('malformed CogSeed coordination');
    assertCogSeedCoordinationId(value.coordinationId);
    assertCogSeedTaskId(value.parentTaskId);
    return value;
  } catch (error) {
    if (isMissing(error)) return null;
    if (error instanceof SyntaxError) throw new Error('malformed CogSeed coordination');
    throw error;
  }
}

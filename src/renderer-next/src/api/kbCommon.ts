export type KbLibraryKind = 'personal' | 'workspace' | 'external';

export type KbLibraryScope = {
  kind: KbLibraryKind;
  spaceId: string | null;
  dir: string;
};

export type KbAccountGeneration = { current: number };
export type KbAsyncGuard = () => boolean;

function normalizeDir(value?: string | null): string {
  return String(value ?? '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
}

export function makeKbLibraryScope(input: {
  kind?: 'personal' | 'workspace';
  spaceId?: string | null;
  dir?: string | null;
  isExternal?: boolean;
}): KbLibraryScope {
  const spaceId = input.isExternal ? null : String(input.spaceId ?? '').trim() || null;
  if (input.kind === 'workspace' && !spaceId) throw new Error('space id required');

  const rawDir = normalizeDir(input.dir);
  if (input.isExternal) {
    if (rawDir && rawDir !== 'external' && !rawDir.startsWith('external/')) {
      throw new Error('external path required');
    }
    return { kind: 'external', spaceId: null, dir: rawDir || 'external' };
  }
  return { kind: input.kind ?? (spaceId ? 'workspace' : 'personal'), spaceId, dir: rawDir };
}

export function isSameKbLibraryScope(left: KbLibraryScope, right: KbLibraryScope): boolean {
  return left.kind === right.kind
    && (left.spaceId ?? '') === (right.spaceId ?? '')
    && left.dir === right.dir;
}

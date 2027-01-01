import { describe, expect, it } from 'vitest';
import {
  isSameKbLibraryScope,
  makeKbLibraryScope,
  type KbLibraryScope,
} from '../../src/renderer-next/src/api/kbCommon';

describe('knowledge base library scope', () => {
  it('creates a personal scope without a space id', () => {
    expect(makeKbLibraryScope({ spaceId: '', dir: '/产品调研/' })).toEqual({
      kind: 'personal',
      spaceId: null,
      dir: '产品调研',
    });
  });

  it('requires a space id for workspace scopes', () => {
    expect(makeKbLibraryScope({ spaceId: 'sp_doc123', dir: 'notes' })).toEqual({
      kind: 'workspace',
      spaceId: 'sp_doc123',
      dir: 'notes',
    });
    expect(() => makeKbLibraryScope({ kind: 'workspace', spaceId: '', dir: '' }))
      .toThrow('space id required');
  });

  it('keeps external paths inside the external root', () => {
    expect(makeKbLibraryScope({ isExternal: true, dir: '' })).toEqual({
      kind: 'external',
      spaceId: null,
      dir: 'external',
    });
    expect(makeKbLibraryScope({ isExternal: true, dir: '/external/同步资料/' }).dir)
      .toBe('external/同步资料');
    expect(() => makeKbLibraryScope({ isExternal: true, dir: 'notes' })).toThrow('external path');
  });

  it('compares normalized scopes', () => {
    const personal: KbLibraryScope = makeKbLibraryScope({ dir: '/产品调研/' });
    const workspace: KbLibraryScope = makeKbLibraryScope({ spaceId: 'sp_doc123', dir: '/notes/' });

    expect(isSameKbLibraryScope(personal, makeKbLibraryScope({ dir: '产品调研' }))).toBe(true);
    expect(isSameKbLibraryScope(workspace, makeKbLibraryScope({
      spaceId: 'sp_doc123',
      dir: 'notes',
    }))).toBe(true);
    expect(isSameKbLibraryScope(workspace, makeKbLibraryScope({
      spaceId: 'sp_other123',
      dir: 'notes',
    }))).toBe(false);
    expect(isSameKbLibraryScope(workspace, makeKbLibraryScope({
      spaceId: 'sp_doc123',
      dir: 'notes/alpha',
    }))).toBe(false);
  });
});

import { describe, it, expect, vi, beforeEach } from 'vitest';

// 空间库索引器打桩（better-sqlite3 在单测环境不可加载）
vi.mock('../../../src/main/features/project_library_indexer', () => ({
  listFiles: vi.fn(() => []),
  readFileChunks: vi.fn(() => []),
  enqueue: vi.fn(),
  reconcile: vi.fn(),
  statusSummary: vi.fn(() => ({})),
  spaceLibraryEvents: { on: vi.fn(), off: vi.fn(), emit: vi.fn() },
}));

import * as spaceLibrary from '../../../src/main/features/project_library_indexer';
import { findReadyByBasenameInSpace, pinnedSpaceHitsForFile } from '../../../src/main/features/kb_qa';

const listFilesMock = vi.mocked(spaceLibrary.listFiles);
const readChunksMock = vi.mocked(spaceLibrary.readFileChunks);

describe('space qa basename pin scoping', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listFilesMock.mockReturnValue([
      { rel_path: '教材/复习.pdf', status: 'ready', kind: 'pdf', bytes: 10, mtime: 1, chunks: 3, sha1: 'x', error: null } as any,
      { rel_path: '题库.pdf', status: 'ready', kind: 'pdf', bytes: 10, mtime: 2, chunks: 5, sha1: 'y', error: null } as any,
    ]);
    readChunksMock.mockImplementation((_uid, _sid, rel) => (
      rel === '教材/复习.pdf'
        ? [{ chunk_idx: 0, title: null, content: '傅里叶变换与采样定理' }]
        : [{ chunk_idx: 0, title: null, content: '期末复习选择题' }]
    ) as any);
  });

  it('pins basename matches from the active space only (never personal/other spaces)', () => {
    const hits = findReadyByBasenameInSpace('u1', 'sp1', '复习.pdf');
    expect(hits).toEqual(['教材/复习.pdf']);
    // listFiles 必须只查当前空间
    expect(listFilesMock).toHaveBeenCalledWith('u1', 'sp1');
  });

  it('builds space-scoped pinned hits for the matched file', () => {
    const hits = pinnedSpaceHitsForFile('u1', 'sp1', '教材/复习.pdf');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({ source: 'library', scope: 'space', path: '教材/复习.pdf', chunkIdx: 0 });
  });

  it('returns nothing when the basename does not exist in the space', () => {
    expect(findReadyByBasenameInSpace('u1', 'sp1', '不存在.pdf')).toEqual([]);
  });
});

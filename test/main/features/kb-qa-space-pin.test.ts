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

vi.mock('../../../src/main/model/core-agent/ask-materials', () => ({
  askMaterials: async () => ({ hasEvidence: false, reason: 'no_material', hits: [], summary: [] }),
  formatEvidence: (result: { hits: Array<{ snippet: string }> }) => result.hits.map(hit => hit.snippet).join(' '),
}));

import * as spaceLibrary from '../../../src/main/features/project_library_indexer';
import { findReadyByBasenameInSpace, kbAskStream, pinnedSpaceHitsForFile } from '../../../src/main/features/kb_qa';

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

  it('does not pin a same-named file from a sibling folder during scoped Q&A', async () => {
    const file = listFilesMock('u1', 'sp1')[0];
    listFilesMock.mockReturnValue([file, { ...file, rel_path: '教材补充/复习.pdf' }]);
    const stream = vi.fn(async function* () {
      yield { type: 'delta', text: '教材/复习.pdf#chunk 0：只使用教材' };
    });
    const events = [];
    for await (const event of kbAskStream('u1', { spaceId: 'sp1', dir: '教材', question: '复习.pdf 讲了什么？' }, { stream })) events.push(event);
    expect(events.at(-1)).toMatchObject({ evidence: [{ path: '教材/复习.pdf' }] });
    expect(readChunksMock).not.toHaveBeenCalledWith('u1', 'sp1', '教材补充/复习.pdf');
  });

  it('builds space-scoped pinned hits for the matched file', () => {
    const hits = pinnedSpaceHitsForFile('u1', 'sp1', '教材/复习.pdf');
    expect(hits.length).toBeGreaterThan(0);
    expect(hits[0]).toMatchObject({ source: 'library', scope: 'space', path: '教材/复习.pdf', chunkIdx: 0 });
  });

  it('returns nothing when the basename does not exist in the space', () => {
    expect(findReadyByBasenameInSpace('u1', 'sp1', '不存在.pdf')).toEqual([]);
  });
  it('answers the same file name with only the active space evidence and returns its provenance', async () => {
    readChunksMock.mockImplementation((_uid, spaceId) => [
      { chunk_idx: 0, title: null, content: spaceId === 'sp1' ? 'First space theorem' : 'Second space theorem' },
    ]);
    for (const [spaceId, visible, excluded] of [
      ['sp1', 'First space theorem', 'Second space theorem'],
      ['sp2', 'Second space theorem', 'First space theorem'],
      ['sp1', 'First space theorem', 'Second space theorem'],
    ]) {
      const stream = vi.fn(async function* (input: { systemPrompt: string }) {
        expect(input.systemPrompt).toContain(visible);
        expect(input.systemPrompt).not.toContain(excluded);
        yield { type: 'delta', text: `教材/复习.pdf#chunk 0：${visible}` };
      });
      const events = [];
      for await (const event of kbAskStream('u1', { spaceId, question: '复习.pdf 讲了什么？' }, { stream })) events.push(event);
      expect(stream).toHaveBeenCalledTimes(1);
      expect(events.at(-1)).toMatchObject({ type: 'final', evidence: [{ scope: 'space', spaceId, path: '教材/复习.pdf' }] });
    }
  });

});

/**
 * kb_mindmap (知识库多级脑图，本地化 notebooklm mind-map 协议) — 层级树生成。
 *
 * mocks kb_summary.collectReadyDocLines + deps.complete，验证多级 JSON 解析 /
 * 缓存 / 降级路径。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';

// kb_mindmap 现在读 collectReadyDocs（返回 {path,text}[]，供作用域回执用）。
// 测试仍按"要点行字符串"写，由 here 的适配层从 `## <path>` 头里推出 path。
const { rawCollectMock } = vi.hoisted(() => ({ rawCollectMock: vi.fn(() => [] as string[]) }));
vi.mock('../../../src/main/features/kb_summary', () => ({
  collectReadyDocs: (uid: string, opts: unknown) =>
    rawCollectMock(uid as never, opts as never).map((text: string) => {
      const m = /^##\s+(\S+)/.exec(String(text || ''));
      return { path: m ? m[1] : '', text: String(text || '') };
    }),
}));

const { TMP_ROOT } = vi.hoisted(() => {
  const fsMod = { mkdtempSync: (p: string) => `${p}kb-mind-test-${Date.now()}` };
  const dir = fsMod.mkdtempSync(require('node:os').tmpdir() + '/');
  return { TMP_ROOT: dir };
});

vi.mock('../../../src/main/paths', () => ({ userLocalRoot: (userId: string) => path.join(TMP_ROOT, userId, 'local') }));

import {
  kbMindmap,
  parseMindJson,
  _internals,
  saveMindmap,
  listMindmaps,
  loadMindmap,
  deleteMindmap,
  mindKey,
} from '../../../src/main/features/kb_mindmap';

const SAMPLE = JSON.stringify({
  root: {
    label: '软件工程与AI',
    children: [
      { label: 'AI数学推理与修复', children: [{ label: 'AST-Surgery', children: [] }] },
      { label: 'AI编程工具', children: [{ label: 'Claude Code', children: [] }, { label: 'Copilot', children: [] }] },
    ],
  },
});

function completeOk(text: string) {
  return vi.fn(async () => ({ ok: true, text, error: '' }));
}

beforeEach(() => {
  rawCollectMock.mockReset();
  _internals.clearCacheForTests();
  fs.rmSync(path.join(TMP_ROOT, 'u1', 'local', 'kb-mindmaps.json'), { force: true });
});

describe('kb_mindmap', () => {
  it('generates a multi-level tree from library doc lines', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\n要点……', '## lib/b.docx\n要点……']);
    const complete = completeOk(SAMPLE);
    const res = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(res.source).toBe('generated');
    expect(res.root.label).toBe('软件工程与AI');
    expect(res.root.children.length).toBe(2);
    expect(res.root.children[0].children[0].label).toBe('AST-Surgery');
    expect(res.root.children[1].children.length).toBe(2);
    // LLM 收到要点 + 层级协议
    const msg = complete.mock.calls[0][0];
    expect(msg.message).toContain('lib/a.pdf');
    expect(msg.systemPrompt).toContain('children');
  });

  /**
   * 作用域回执（2026-09-16 真机事故回归面）。
   *
   * 渲染层已更新为传 `doc`、主进程还是旧代码（不认识 doc，静默退回"整库前 10 个
   * 文件"）时，界面会拿整库脑图冒充"本文档脑图"（事故里那份 ECS 早会转写的脑图
   * 全是 1/、11/16/、from-tasks/ 里别的文件的内容）。回执就是为了让渲染层能识别
   * 这种错配并丢弃结果。
   */
  it('回执 scope=doc 且 files 恰好是请求的那一份', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.docx\n正文要点']);
    const res = await kbMindmap('u1', { doc: 'lib/a.docx' }, { complete: completeOk(SAMPLE) });
    expect(res.source).toBe('generated');
    expect(res.scope).toBe('doc');
    expect(res.files).toEqual(['lib/a.docx']);
  });

  it('does not read a same-named personal file when the requested space file is missing', async () => {
    rawCollectMock.mockReturnValueOnce([]).mockReturnValueOnce(['## lib/a.docx\nDifferent personal content']);
    const complete = completeOk(SAMPLE);
    const res = await kbMindmap('u1', { spaceId: 'sp1', doc: 'lib/a.docx' }, { complete });
    expect(res).toMatchObject({ source: 'degraded', reason: 'not-found', scope: 'doc', files: [] });
    expect(rawCollectMock).toHaveBeenCalledTimes(1);
    expect(rawCollectMock).toHaveBeenCalledWith('u1', expect.objectContaining({ spaceId: 'sp1', doc: 'lib/a.docx' }));
    expect(complete).not.toHaveBeenCalled();
  });

  it('does not send a partial batch to the model if one selected file disappears', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.docx\nFirst file']);
    const complete = completeOk(SAMPLE);
    const res = await kbMindmap('u1', { spaceId: 'sp1', docs: ['lib/a.docx', 'lib/b.docx'] }, { complete });
    expect(res).toMatchObject({ source: 'degraded', reason: 'not-found', scope: 'docs', files: ['lib/a.docx'] });
    expect(complete).not.toHaveBeenCalled();
  });

  it('回执 scope=docs 且 files 恰好是请求的多份文件（批量脑图）', async () => {
    rawCollectMock.mockImplementation((_uid: string, opts: { docs?: string[] }) =>
      (opts.docs || []).map((path: string) => `## ${path}\n要点`));
    const complete = completeOk(SAMPLE);
    const res = await kbMindmap('u1', {
      spaceId: 'sp1',
      docs: ['教材/a.pdf', '教材/b.pdf'],
    }, { complete });

    expect(res.source).toBe('generated');
    expect(res.scope).toBe('docs');
    expect(res.files).toEqual(['教材/a.pdf', '教材/b.pdf']);
    expect(rawCollectMock.mock.calls[0][1]).toMatchObject({
      spaceId: 'sp1',
      docs: ['教材/a.pdf', '教材/b.pdf'],
    });
    expect(complete.mock.calls[0][0].message).toContain('教材/a.pdf');
    expect(complete.mock.calls[0][0].message).toContain('教材/b.pdf');
  });

  it('回执 scope=dir 且列出实际纳入的文件（整库脑图）', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.docx\nA', '## lib/b.pdf\nB']);
    const res = await kbMindmap('u1', { dir: 'lib' }, { complete: completeOk(SAMPLE) });
    expect(res.scope).toBe('dir');
    expect(res.files).toEqual(['lib/a.docx', 'lib/b.pdf']);
  });

  it('回执 scope=text（基于对话回答生成，无文件）', async () => {
    rawCollectMock.mockReturnValue([]);
    const res = await kbMindmap('u1', { text: '一段回答文本' }, { complete: completeOk(SAMPLE) });
    expect(res.scope).toBe('text');
    expect(res.files).toEqual([]);
  });

  it('指定 doc 但库里读不到 → degraded/not-found（不再含糊成"空库"）', async () => {
    rawCollectMock.mockReturnValue([]);
    const res = await kbMindmap('u1', { doc: 'lib/gone.txt' }, { complete: completeOk('{}') });
    expect(res.source).toBe('degraded');
    expect(res.reason).toBe('not-found');
    expect(res.scope).toBe('doc');
  });

  it('降级/缓存路径也带作用域回执（渲染层任何时候都能校验）', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.docx\nx']);
    const cached = await kbMindmap('u1', { doc: 'lib/a.docx' }, { complete: completeOk(SAMPLE) });
    expect(cached.source).toBe('generated');
    const second = await kbMindmap('u1', { doc: 'lib/a.docx' }, { complete: completeOk(SAMPLE) });
    expect(second.source).toBe('cached');
    expect(second.scope).toBe('doc');
    expect(second.files).toEqual(['lib/a.docx']);

    // 降级路径：清缓存后换一份文档，确保走真实调用而不是缓存
    _internals.clearCacheForTests();
    rawCollectMock.mockReturnValue(['## lib/b.docx\ny']);
    const failed = await kbMindmap('u1', { doc: 'lib/b.docx' }, {
      complete: async () => ({ ok: false, text: '', error: 'provider down' }),
    });
    expect(failed.source).toBe('degraded');
    expect(failed.scope).toBe('doc');
    expect(failed.files).toEqual(['lib/b.docx']);
  });

  it('serves cached result on the same fingerprint', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    const complete = completeOk(SAMPLE);
    const first = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(first.source).toBe('generated');
    const second = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(second.source).toBe('cached');
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('degrades to a single node when there are no ready docs', async () => {
    rawCollectMock.mockReturnValue([]);
    const res = await kbMindmap('u1', { dir: 'lib' }, { complete: completeOk('{}') });
    expect(res.source).toBe('degraded');
    expect(res.reason).toBe('empty');
    expect(res.root.label).toBe('知识库');
    expect(res.root.children).toEqual([]);
  });

  it('degrades when the model fails', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    const complete = vi.fn(async () => ({ ok: false, text: '', error: 'provider down' }));
    const res = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(res.source).toBe('degraded');
    expect(res.reason).toBe('model-failed');
  });

  it('parses the tree out of model text with code fences', () => {
    const root = parseMindJson(`输出：\n\`\`\`json\n${SAMPLE}\n\`\`\``);
    expect(root.label).toBe('软件工程与AI');
    expect(root.children[1].children[0].label).toBe('Claude Code');
  });

  it('extracts optional source field for traceability', () => {
    const root = parseMindJson(JSON.stringify({
      root: { label: 'R', children: [{ label: 'A', source: 'AST-Surgery.pdf', children: [{ label: 'A1', children: [] }] }] },
    }));
    expect(root.children[0].source).toBe('AST-Surgery.pdf');
    expect(root.children[0].children[0].source).toBeUndefined();
  });

  it('reads a model tree followed by another JSON object, including quoted braces', () => {
    const tree = { root: { label: 'Notes about {"a": 1}', children: [{ name: 'Leaf', doc: 'a.md' }] } };
    expect(parseMindJson(`Metadata: {"count":1}\n${JSON.stringify(tree)}\nReceipt: {"done":true}`))
      .toEqual({ label: tree.root.label, children: [{ label: 'Leaf', source: 'a.md', children: [] }] });
  });

  it('reports prose and unrelated JSON as a generation failure', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    const result = await kbMindmap('u1', { dir: 'lib' }, { complete: completeOk('Output: {"root":{"children":"invalid"}}') });
    expect(result).toMatchObject({ source: 'degraded', reason: 'model-failed' });
    expect(() => parseMindJson('[{"label":"not a tree"}]')).toThrow();
  });

  it('retries malformed output once with the same scoped document input', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    const complete = vi.fn<Parameters<typeof kbMindmap>[2]['complete']>()
      .mockResolvedValueOnce({ ok: true, text: '{"root":', error: '' })
      .mockResolvedValueOnce({ ok: true, text: SAMPLE, error: '' });
    const result = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(result).toMatchObject({ source: 'generated', files: ['lib/a.pdf'] });
    expect(complete).toHaveBeenCalledTimes(2);
    expect(complete.mock.calls[1][0].message).toBe(complete.mock.calls[0][0].message);
  });

  it('force regenerates instead of serving the cache', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    const complete = completeOk(SAMPLE);
    const first = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(first.source).toBe('generated');
    const cached = await kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(cached.source).toBe('cached');
    const forced = await kbMindmap('u1', { dir: 'lib', force: true }, { complete });
    expect(forced.source).toBe('generated');
    expect(complete).toHaveBeenCalledTimes(2);
  });

  it('coalesces concurrent duplicate requests into one LLM call (single-flight)', async () => {
    rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
    type CompleteRes = { ok: boolean; text: string; error: string };
    let release!: (v: CompleteRes) => void;
    const gate = new Promise<CompleteRes>((r) => { release = r; });
    const complete = vi.fn(() => gate);
    // 未 await 即发起第二次：应复用同一在途 Promise，不重复调 LLM
    const p1 = kbMindmap('u1', { dir: 'lib' }, { complete });
    const p2 = kbMindmap('u1', { dir: 'lib' }, { complete });
    expect(complete).toHaveBeenCalledTimes(1);
    release({ ok: true, text: SAMPLE, error: '' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1.source).toBe('generated');
    expect(r2.source).toBe('generated');
    expect(r2.root.children.length).toBe(2);
    expect(complete).toHaveBeenCalledTimes(1);
  });

  it('degrades on LLM timeout and caches the late-arriving success for instant retry', async () => {
    vi.useFakeTimers();
    try {
      rawCollectMock.mockReturnValue(['## lib/a.pdf\nx']);
      type CompleteRes = { ok: boolean; text: string; error: string };
      let release!: (v: CompleteRes) => void;
      const gate = new Promise<CompleteRes>((r) => { release = r; });
      const complete = vi.fn(() => gate);
      const firstP = kbMindmap('u1', { dir: 'lib' }, { complete });
      await vi.advanceTimersByTimeAsync(181_000); // 超过 180s 上限
      const first = await firstP;
      expect(first.source).toBe('degraded');
      expect(first.reason).toBe('timeout');
      expect(first.root).toEqual({ label: '知识库', children: [] });
      // 迟到的成功结果到达 → 兜底写入缓存；随即重试（同指纹）应秒出且不再调 LLM
      release({ ok: true, text: SAMPLE, error: '' });
      await vi.advanceTimersByTimeAsync(0);
      await Promise.resolve();
      const second = await kbMindmap('u1', { dir: 'lib' }, { complete });
      expect(second.source).toBe('cached');
      expect(second.root.label).toBe('软件工程与AI');
      expect(second.root.children.length).toBe(2);
      expect(complete).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('kb_mindmap store', () => {
  it('saves scoped keys in explicit user local storage and isolates users', () => {
    const scope = { kind: 'workspace', spaceId: 'spc1' };
    const key = mindKey(scope, null, 'lib/a.docx');
    expect(key).toBe('workspace:spc1|doc:lib/a.docx');
    expect(mindKey({ kind: 'personal' }, 'lib')).toBe('personal|dir:lib');
    expect(listMindmaps('u1')).toEqual([]);

    const root = { label: '根', children: [{ label: '分支', children: [] }] };
    saveMindmap('u1', key, root);
    saveMindmap('u2', key, { label: '另一个用户', children: [] });
    expect(listMindmaps('u1').map(item => item.key)).toEqual([key]);
    expect(loadMindmap('u1', key)).toEqual(root);
    expect(loadMindmap('u2', key)).toEqual({ label: '另一个用户', children: [] });
    expect(loadMindmap('u1', 'space:nope')).toBeNull();
    expect(fs.existsSync(path.join(TMP_ROOT, 'u1', 'local', 'kb-mindmaps.json'))).toBe(true);
    expect(fs.existsSync(path.join(TMP_ROOT, 'u2', 'local', 'kb-mindmaps.json'))).toBe(true);
  });

  it('rejects unsafe keys, oversized trees and malformed roots', () => {
    const root = { label: '根', children: [] };
    expect(() => saveMindmap('u1', 'old-global-key', root)).toThrow('invalid mind map');
    expect(() => saveMindmap('u1', 'workspace:../evil|doc:a', root)).toThrow('invalid mind map');
    expect(() => saveMindmap('u1', 'personal|doc:' + 'a'.repeat(501), root)).toThrow('invalid mind map');
    expect(() => saveMindmap('u1', 'personal|doc:a.md', { label: '', children: [] })).toThrow('invalid mind map');
    let deep: any = { label: 'leaf', children: [] };
    for (let i = 0; i < 9; i += 1) deep = { label: `level-${i}`, children: [deep] };
    expect(() => saveMindmap('u1', 'personal|doc:a.md', deep)).toThrow('invalid mind map');
    expect(loadMindmap('u1', 'personal|doc:a.md')).toBeNull();
  });

  it('overwrites the same scoped key and persists across re-reads', () => {
    const key = mindKey({ kind: 'personal' }, 'lib');
    saveMindmap('u1', key, { label: '旧', children: [] });
    saveMindmap('u1', key, { label: '新', children: [] });
    expect(loadMindmap('u1', key)?.label).toBe('新');
    expect(listMindmaps('u1')).toHaveLength(1);
  });

  it('counts the root and keeps the last valid archive when a larger preview cannot be saved', () => {
    const key = mindKey({ kind: 'personal' });
    const root = { label: 'Root', children: Array(119).fill({ label: 'Item', children: [] }) };
    saveMindmap('u1', key, root);
    expect(() => saveMindmap('u1', key, { ...root, children: [...root.children, root.children[0]] })).toThrow();
    expect(loadMindmap('u1', key)?.children).toHaveLength(119);
  });

  it('deletes a saved mind map by scoped key (returns false for missing keys)', () => {
    const key = mindKey({ kind: 'workspace', spaceId: 'sp-del' });
    saveMindmap('u1', key, { label: '待删', children: [] });
    expect(loadMindmap('u1', key)?.label).toBe('待删');
    expect(deleteMindmap('u1', key)).toBe(true);
    expect(loadMindmap('u1', key)).toBeNull();
    expect(deleteMindmap('u1', key)).toBe(false);
  });
});

it('exports the validated tree and rejects unsupported files', async () => {
  const {mindmapExportData} = await import('../../../src/main/features/kb_mindmap');
  const source = {root:{label:'<script>',children:[]},layout:'mind',format:'svg'};
  expect(mindmapExportData(source).bytes.toString()).toContain('&lt;script&gt;');
  expect(mindmapExportData({...source,format:'markdown'}).extension).toBe('md');
  expect(() => mindmapExportData({...source,format:'png',png:new Uint8Array(8)})).toThrow();
  expect(() => mindmapExportData({...source,format:'html'})).toThrow();
  expect(() => mindmapExportData({...source,root:null})).toThrow();
});

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { makeMinimalPptx, makeMinimalXlsx } from '../../fixtures/make-minimal-office';
import { drainMainRuntimeForTest } from '../../helpers/drain-main-runtime';

vi.mock('../../../src/main/logger', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

/**
 * contexts.ts tests for the single-region user-owned model. Mocks
 * kb_indexer + search so mutation side-effects don't pull in fastembed /
 * sqlite-vec at module load — we're testing the filesystem + path-safety
 * contract here, not indexer behaviour (covered in kb_indexer.test.ts).
 */

let tmpDir: string;
let prevWs: string | undefined;
const TEST_UID = 'u1';

const kbEnqueueCalls: Array<{ userId: string; relPath: string; op: string }> = [];
vi.mock('../../../src/main/features/kb_indexer', () => ({
  enqueue: (userId: string, relPath: string, op = 'upsert') => {
    kbEnqueueCalls.push({ userId, relPath, op });
  },
  // Surface a no-op kbEvents so code paths that import it don't NPE.
  kbEvents: { on: () => {}, off: () => {}, emit: () => {} },
}));

const searchCalls: Array<{ action: string; userId: string; path: string }> = [];
vi.mock('../../../src/main/features/search', () => ({
  upsertContext: (userId: string, path: string) => {
    searchCalls.push({ action: 'upsert', userId, path });
  },
  dropContext: (userId: string, path: string) => {
    searchCalls.push({ action: 'drop', userId, path });
  },
  // Minimal no-op stubs for other helpers that contexts.ts doesn't use.
}));

beforeEach(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-contexts-'));
  prevWs = process.env.COGSEED_WORKSPACE_ROOT;
  process.env.COGSEED_WORKSPACE_ROOT = tmpDir;
  kbEnqueueCalls.length = 0;
  searchCalls.length = 0;
  vi.resetModules();
  const users = await import('../../../src/main/features/users');
  users.activateUser(TEST_UID);
});

afterEach(async () => {
  await drainMainRuntimeForTest();
  process.env.COGSEED_WORKSPACE_ROOT = prevWs;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function loadContexts() {
  // Pin i18n to zh so assertions on Chinese error substrings stay stable.
  const i18n = await import('../../../src/main/i18n');
  i18n.setCurrentLang('zh');
  return import('../../../src/main/features/contexts');
}

function ctxRoot(): string {
  return path.join(tmpDir, TEST_UID, 'cloud', 'contexts');
}

function writeFile(rel: string, body: string | Buffer): void {
  const full = path.join(ctxRoot(), rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, body);
}

describe('contexts › path safety', () => {
  it('writeContextFile rejects path traversal', async () => {
    const c = await loadContexts();
    const r = c.writeContextFile('../evil.md', 'x');
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/invalid path|escapes/i);
  });

  it('writeContextFile rejects double-dot segment', async () => {
    const c = await loadContexts();
    const r = c.writeContextFile('foo/../bar.md', 'x');
    expect(r.ok).toBe(false);
  });

  it('writeContextFile rejects dot-prefixed segment (reserved .kb/ etc)', async () => {
    const c = await loadContexts();
    const r = c.writeContextFile('.kb/evil.md', 'x');
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/hidden/i);
  });

  it('uploadContextFile rejects traversal', async () => {
    const c = await loadContexts();
    const r = c.uploadContextFile('../evil.pdf', Buffer.from([1, 2, 3]));
    expect(r.ok).toBe(false);
  });

  it('uploadContextFile rejects dot-prefixed target', async () => {
    const c = await loadContexts();
    const r = c.uploadContextFile('.cogseed-native-deps-verified.json', Buffer.from('{}'));
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/hidden/i);
  });

  it('createContextDir rejects dot-prefixed', async () => {
    const c = await loadContexts();
    const r = c.createContextDir('.hidden');
    expect(r.ok).toBe(false);
  });

  it('updateContextFile refuses to touch _INDEX.md', async () => {
    writeFile('_INDEX.md', '# idx');
    const c = await loadContexts();
    const r = c.updateContextFile('_INDEX.md', 'tampered');
    expect(r.ok).toBe(false);
    expect((r as any).error).toContain('系统索引');
  });
});

describe('contexts › writeContextFile', () => {
  it('creates nested dirs as needed', async () => {
    const c = await loadContexts();
    const r = c.writeContextFile('domain/sub/note.md', '# Note\nbody');
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(path.join(ctxRoot(), 'domain/sub/note.md'), 'utf8')).toBe('# Note\nbody');
  });

  it('accepts every text extension in the whitelist', async () => {
    const c = await loadContexts();
    const exts = ['.md', '.markdown', '.txt', '.csv', '.tsv', '.json', '.yaml', '.yml', '.log'];
    for (const ext of exts) {
      const r = c.writeContextFile(`f${ext}`, 'content');
      expect(r.ok, ext).toBe(true);
    }
  });

  it('rejects binary extensions (use uploadContextFile)', async () => {
    const c = await loadContexts();
    const r = c.writeContextFile('bad.pdf', 'x');
    expect(r.ok).toBe(false);
    expect((r as any).error).toContain('.pdf');
  });

  it('triggers kb_indexer enqueue + search upsert', async () => {
    const c = await loadContexts();
    c.writeContextFile('note.md', '# note');
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'note.md', op: 'upsert' });
    expect(searchCalls).toContainEqual({ action: 'upsert', userId: TEST_UID, path: 'note.md' });
  });

  it('does not enqueue for _INDEX.md writes', async () => {
    const c = await loadContexts();
    c.writeContextFile('_INDEX.md', '# idx');
    expect(kbEnqueueCalls).toHaveLength(0);
  });
});

describe('contexts › content-level dedup', () => {
  it('rejects upload with sha1 matching a different path in the SAME library', async () => {
    const c = await loadContexts();
    // Seed: write real PDF bytes at /work/a.pdf so the KB flow produces a
    // kb_files row (indexer is mocked, so we seed kb_vector directly).
    const buf = Buffer.from('%PDF-1.4\n%%EOF\n'); // minimal PDF-ish payload
    const up1 = c.uploadContextFile('work/a.pdf', buf);
    expect(up1.ok).toBe(true);

    // Insert a ready kb_files row so findBySha1 has something to match on.
    const kb = await import('../../../src/main/features/kb_vector');
    const crypto = await import('node:crypto');
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'work/a.pdf', kind: 'pdf', bytes: buf.length, mtime: 1, sha1,
      chunks: [{ title: 't', content: 'c', embedding: new Array(512).fill(0) }],
    });

    // Now upload identical bytes at a different path in the same library → must reject.
    const up2 = c.uploadContextFile('work/dup.pdf', buf);
    expect(up2.ok).toBe(false);
    expect(up2).toMatchObject({
      ok: false,
      code: 'duplicate_content',
      existingDir: 'work',
    });
    expect((up2 as { ok: false; error: string }).error).not.toMatch(/work|a\.pdf/);
    // 命中时带上"已有内容在哪一份"，供弹窗提示（base64 上传没有可再读的源文件，
    // 因此不发覆盖 token —— 覆盖只对"从本地路径导入"开放）
    expect((up2 as { existingPath?: string }).existingPath).toBe('work/a.pdf');
    expect((up2 as { duplicateToken?: string }).duplicateToken).toBeUndefined();
    // Sanity: file should NOT be written to disk.
    expect(fs.existsSync(path.join(ctxRoot(), 'work/dup.pdf'))).toBe(false);
  });

  it('rejects re-upload of identical content to the same path too', async () => {
    // Policy: no duplicate bytes anywhere — even re-uploading the same file
    // to its original path should prompt the user rather than silently no-op.
    const c = await loadContexts();
    const buf = Buffer.from('%PDF-1.4\n%%EOF\n');
    expect(c.uploadContextFile('work/a.pdf', buf).ok).toBe(true);

    const kb = await import('../../../src/main/features/kb_vector');
    const crypto = await import('node:crypto');
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'work/a.pdf', kind: 'pdf', bytes: buf.length, mtime: 1, sha1,
      chunks: [{ title: 't', content: 'c', embedding: new Array(512).fill(0) }],
    });

    const up2 = c.uploadContextFile('work/a.pdf', buf);
    expect(up2.ok).toBe(false);
    expect(up2).toMatchObject({
      ok: false,
      code: 'duplicate_content',
      existingDir: 'work',
    });
  });

  it('rejects writeContextFile with sha1 matching a different path in the same library', async () => {
    const c = await loadContexts();
    const content = '# Hello\n\nshared note body';
    expect(c.writeContextFile('notes/a.md', content).ok).toBe(true);

    const kb = await import('../../../src/main/features/kb_vector');
    const crypto = await import('node:crypto');
    const sha1 = crypto.createHash('sha1').update(content, 'utf8').digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'notes/a.md', kind: 'text', bytes: Buffer.byteLength(content), mtime: 1, sha1,
      chunks: [{ title: 't', content, embedding: new Array(512).fill(0) }],
    });

    const w2 = c.writeContextFile('notes/copy.md', content);
    expect(w2.ok).toBe(false);
    expect(w2).toMatchObject({
      ok: false,
      code: 'duplicate_content',
      existingDir: 'notes',
    });
  });

  it('allows identical content in a DIFFERENT library (同一资料可放进多个库)', async () => {
    const c = await loadContexts();
    const buf = Buffer.from('%PDF-1.4\n%%EOF\n');
    expect(c.uploadContextFile('work/a.pdf', buf).ok).toBe(true);

    const kb = await import('../../../src/main/features/kb_vector');
    const crypto = await import('node:crypto');
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'work/a.pdf', kind: 'pdf', bytes: buf.length, mtime: 1, sha1,
      chunks: [{ title: 't', content: 'c', embedding: new Array(512).fill(0) }],
    });

    // 真机反馈：同一份 PDF 想同时放进「智能」和另一个库时被全库去重拦住。
    // 现在的口径是"同库内不重复，跨库允许"。
    const up = c.uploadContextFile('archive/a.pdf', buf);
    expect(up.ok).toBe(true);
    expect(fs.existsSync(path.join(ctxRoot(), 'archive/a.pdf'))).toBe(true);
  });

  it('importContextFileAsDuplicate：显式覆盖把被拦下的文件按新名字导入同库', async () => {
    const c = await loadContexts();
    const crypto = await import('node:crypto');
    const kb = await import('../../../src/main/features/kb_vector');
    const buf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'work/a.pdf', kind: 'pdf', bytes: buf.length, mtime: 1, sha1,
      chunks: [{ title: 't', content: 'c', embedding: new Array(512).fill(0) }],
    });
    // 源文件放在库外（模拟用户桌面上那份）
    const sourceAbs = path.join(os.tmpdir(), `ctx-dup-${Date.now()}.pdf`);
    fs.writeFileSync(sourceAbs, buf);

    const blocked = await c.importContextFileFromPath('work/a.pdf', sourceAbs);
    expect(blocked.ok).toBe(false);
    const token = (blocked as { duplicateToken?: string }).duplicateToken;
    expect(typeof token).toBe('string');

    // 目标库内没有同名文件 → 就用原名导入（用户要的是"放进这个库"）
    const overridden = await c.importContextFileAsDuplicate(token as string);
    expect(overridden.ok).toBe(true);
    expect((overridden as { path: string }).path).toBe('work/a.pdf');
    expect(fs.existsSync(path.join(ctxRoot(), 'work/a.pdf'))).toBe(true);

    // 目标路径已被占（而不是内容重复）时，退到 -2 不覆盖任何文件
    const blockedAgain = await c.importContextFileFromPath('work/a.pdf', sourceAbs);
    expect(blockedAgain.ok).toBe(false);
    const retry = await c.importContextFileAsDuplicate((blockedAgain as { duplicateToken: string }).duplicateToken);
    expect(retry.ok).toBe(true);
    expect((retry as { path: string }).path).toBe('work/a-2.pdf');
    expect(fs.existsSync(path.join(ctxRoot(), 'work/a-2.pdf'))).toBe(true);
    fs.rmSync(sourceAbs, { force: true });
  });

  it.each(['switch-account', 'switch-back', 'changed-file', 'concurrent-copies'])(
    'binds duplicate import consent to the selected account and file across %s',
    async (scenario) => {
      const c = await loadContexts();
      const kb = await import('../../../src/main/features/kb_vector');
      const users = await import('../../../src/main/features/users');
      const { createHash } = await import('node:crypto');
      const content = 'The original selected bytes.';
      const source = path.join(tmpDir, 'selected.md');
      fs.writeFileSync(source, content);
      writeFile('work/selected.md', content);
      await kb.setFileStatus(TEST_UID, 'work/selected.md', 'pending', {
        kind: 'text', bytes: content.length, mtime: 1, sha1: createHash('sha1').update(content).digest('hex'),
      });
      const blocked = await c.importContextFileFromPath('work/selected.md', source);
      const token = (blocked as { duplicateToken?: string }).duplicateToken;
      expect(token).toBeTruthy();
      if (scenario === 'concurrent-copies') {
        const another = await c.importContextFileFromPath('work/selected.md', source);
        const results = await Promise.all([
          c.importContextFileAsDuplicate(token!),
          c.importContextFileAsDuplicate((another as { duplicateToken: string }).duplicateToken),
        ]);
        expect(results.every(result => result.ok)).toBe(true);
        expect(results.map(result => result.ok ? result.path : '').sort()).toEqual(['work/selected-2.md', 'work/selected-3.md']);
      } else {
        const other = 'ctx-duplicate-other';
        if (scenario === 'changed-file') fs.writeFileSync(source, 'Different local file contents.');
        else {
          users.activateUser(other);
          if (scenario === 'switch-back') users.activateUser(TEST_UID);
        }
        expect(await c.importContextFileAsDuplicate(token!)).toMatchObject({
          ok: false, code: scenario === 'changed-file' ? 'E_IMPORT_SOURCE_CHANGED' : 'E_IMPORT_TOKEN',
        });
        expect(fs.existsSync(path.join(ctxRoot(), 'work/selected-2.md'))).toBe(false);
        expect(fs.existsSync(path.join(tmpDir, other, 'cloud/contexts/work/selected.md'))).toBe(false);
      }
      expect(await c.importContextFileAsDuplicate(token!)).toMatchObject({ ok: false, code: 'E_IMPORT_TOKEN' });
      expect(fs.readFileSync(path.join(ctxRoot(), 'work/selected.md'), 'utf8')).toBe(content);
    },
  );

  it('被去重拦下的导入也记下本机出处：老库文件靠"重新导入一次原文件"就能拿到本地落点', async () => {
    const crypto = await import('node:crypto');
    const kb = await import('../../../src/main/features/kb_vector');
    const buf = Buffer.from('%PDF-1.4\n%%EOF\n');
    const sha1 = crypto.createHash('sha1').update(buf).digest('hex');
    await kb.upsertFile(TEST_UID, {
      relPath: 'work/b.pdf', kind: 'pdf', bytes: buf.length, mtime: 1, sha1,
      chunks: [{ title: 't', content: 'c', embedding: new Array(512).fill(0) }],
    });
    const sourceDir = path.join(tmpDir, '用户的文件夹');
    fs.mkdirSync(sourceDir, { recursive: true });
    const sourceAbs = path.join(sourceDir, 'b.pdf');
    fs.writeFileSync(sourceAbs, buf);

    const c = await loadContexts();
    const blocked = await c.importContextFileFromPath('work/b.pdf', sourceAbs);
    expect(blocked.ok).toBe(false);

    // 内容 sha1 相同 = 同一份文件：用户已明确指认了这份库内文件在本机的位置
    const links = await import('../../../src/main/features/local_file_links');
    expect(links.localWriteDirForUser(TEST_UID, 'work/b.pdf')).toBe(sourceDir);
  });

  it('覆盖导入 token 只能用一个：重复使用直接失败', async () => {
    const c = await loadContexts();
    const res = await c.importContextFileAsDuplicate('not-a-real-token');
    expect(res.ok).toBe(false);
    expect((res as { code?: string }).code).toBe('E_IMPORT_TOKEN');
  });

  it('allows empty content write/upload without dedup check', async () => {
    const c = await loadContexts();
    // Two empty files at different paths — sha1 of '' is meaningless, don't
    // false-positive on empty stubs users create as placeholders.
    expect(c.writeContextFile('a.md', '').ok).toBe(true);
    expect(c.writeContextFile('b.md', '').ok).toBe(true);
  });

  it('allows writes and uploads when duplicate lookup is unavailable', async () => {
    const kb = await import('../../../src/main/features/kb_vector');
    const spy = vi.spyOn(kb, 'findBySha1').mockImplementation(() => {
      throw new Error('sqlite-vec load failed: 找不到指定的模块。');
    });

    try {
      const c = await loadContexts();
      const written = c.writeContextFile('LICENSE.electron.txt', 'license body');
      const uploaded = c.uploadContextFile('upload.txt', Buffer.from('upload body'));

      expect(written.ok).toBe(true);
      expect(uploaded.ok).toBe(true);
      expect(fs.existsSync(path.join(ctxRoot(), 'LICENSE.electron.txt'))).toBe(true);
      expect(fs.existsSync(path.join(ctxRoot(), 'upload.txt'))).toBe(true);
      expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'LICENSE.electron.txt', op: 'upsert' });
      expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'upload.txt', op: 'upsert' });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('contexts › uploadContextFile', () => {
  it('imports a local file by path without a base64/Buffer IPC copy', async () => {
    const source = path.join(tmpDir, 'picked.md');
    fs.writeFileSync(source, '# imported by path', 'utf8');
    const c = await loadContexts();

    const result = await c.importContextFileFromPath('imports/picked.md', source);

    expect(result).toMatchObject({ ok: true, path: 'imports/picked.md' });
    expect(fs.readFileSync(path.join(ctxRoot(), 'imports', 'picked.md'), 'utf8')).toBe('# imported by path');
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'imports/picked.md', op: 'upsert' });
  });

  it('keeps the original and publishes concurrent same-name imports under separate indexed paths', async () => {
    const c = await loadContexts();
    const dir = path.join(ctxRoot(), 'work');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'report.md'), 'original');
    const results = await Promise.all(['first', 'second'].map(async text => {
      const source = path.join(tmpDir, `${text}.md`);
      fs.writeFileSync(source, text);
      const result = await c.importContextFileFromPath('work/report.md', source);
      if (!result.ok) throw new Error(result.error);
      expect(fs.readFileSync(path.join(ctxRoot(), result.path), 'utf8')).toBe(text);
      expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: result.path, op: 'upsert' });
      return result.path;
    }));
    expect(results.sort()).toEqual(['work/report-2.md', 'work/report-3.md']);
    expect(fs.readFileSync(path.join(dir, 'report.md'), 'utf8')).toBe('original');
  });

  it('serializes path imports so concurrent identical content is rejected once', async () => {
    const first = path.join(tmpDir, 'first.md');
    const second = path.join(tmpDir, 'second.md');
    fs.writeFileSync(first, 'same imported content', 'utf8');
    fs.writeFileSync(second, 'same imported content', 'utf8');
    const c = await loadContexts();

    const [a, b] = await Promise.all([
      c.importContextFileFromPath('a.md', first),
      c.importContextFileFromPath('b.md', second),
    ]);

    expect([a.ok, b.ok].sort()).toEqual([false, true]);
    expect([a, b].find((result) => !result.ok)).toMatchObject({ code: 'duplicate_content' });
  });

  it('rejects a symlinked target directory', async () => {
    const source = path.join(tmpDir, 'source.md');
    const outside = path.join(tmpDir, 'outside');
    fs.writeFileSync(source, 'must stay inside Library', 'utf8');
    fs.mkdirSync(ctxRoot(), { recursive: true });
    fs.mkdirSync(outside, { recursive: true });
    // A directory junction exercises the Windows reparse-point path without
    // requiring Developer Mode or elevated symbolic-link privileges.
    fs.symlinkSync(outside, path.join(ctxRoot(), 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    const c = await loadContexts();

    const result = await c.importContextFileFromPath('linked/escape.md', source);

    expect(result).toMatchObject({ ok: false, code: 'E_IMPORT_TARGET_SYMLINK' });
    expect(fs.existsSync(path.join(outside, 'escape.md'))).toBe(false);
  });

  it('accepts pdf bytes', async () => {
    const c = await loadContexts();
    const r = c.uploadContextFile('doc.pdf', Buffer.from('%PDF-1.4\n'));
    expect(r.ok).toBe(true);
    expect(fs.existsSync(path.join(ctxRoot(), 'doc.pdf'))).toBe(true);
  });

  it('accepts modern Office bytes', async () => {
    const c = await loadContexts();
    const sheet = c.uploadContextFile('scores.xlsx', makeMinimalXlsx());
    const deck = c.uploadContextFile('slides.pptx', makeMinimalPptx());
    const macroDeck = c.uploadContextFile('slides-macro.pptm', makeMinimalPptx({ slides: [['Macro deck']] }));

    expect(sheet.ok).toBe(true);
    expect(deck.ok).toBe(true);
    expect(macroDeck.ok).toBe(true);
    expect(fs.existsSync(path.join(ctxRoot(), 'scores.xlsx'))).toBe(true);
    expect(fs.existsSync(path.join(ctxRoot(), 'slides.pptx'))).toBe(true);
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'scores.xlsx', op: 'upsert' });
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'slides.pptx', op: 'upsert' });
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'slides-macro.pptm', op: 'upsert' });
  });

  it('renders modern Office preview HTML', async () => {
    const c = await loadContexts();
    c.uploadContextFile('scores.xlsx', makeMinimalXlsx({
      rows: [['Name'], ['Ada']],
    }));

    const preview = await c.readContextOfficeHtml('scores.xlsx');
    expect(preview.ok).toBe(true);
    expect((preview as any).kind).toBe('spreadsheet');
    expect((preview as any).html).toContain('Ada');
    expect((preview as any).html).toContain('office-preview office-spreadsheet');
  });

  it('accepts image bytes (non-UTF8 ok)', async () => {
    const c = await loadContexts();
    const r = c.uploadContextFile('img.png', Buffer.from([0xff, 0x80, 0x00, 0x13]));
    expect(r.ok).toBe(true);
  });

  it('rejects unsupported extension', async () => {
    const c = await loadContexts();
    const r = c.uploadContextFile('malware.exe', Buffer.from([0]));
    expect(r.ok).toBe(false);
    expect((r as any).error).toContain('仅支持以下格式');
  });

  it('triggers kb_indexer enqueue', async () => {
    const c = await loadContexts();
    c.uploadContextFile('note.pdf', Buffer.from('x'));
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'note.pdf', op: 'upsert' });
  });
});

describe('contexts › deleteContextTarget', () => {
  it('removes a file + enqueues delete', async () => {
    writeFile('a.md', '# a');
    const c = await loadContexts();
    const r = c.deleteContextTarget('a.md');
    expect(r.ok).toBe(true);
    expect(r.ok && r.deletedPaths).toEqual(['a.md']);
    expect(fs.existsSync(path.join(ctxRoot(), 'a.md'))).toBe(false);
    expect(kbEnqueueCalls).toContainEqual({ userId: TEST_UID, relPath: 'a.md', op: 'delete' });
  });

  it('recursively removes a dir and enqueues deletes for each file', async () => {
    writeFile('domain/a.md', '# a');
    writeFile('domain/b.pdf', 'PDF');
    const c = await loadContexts();
    const r = c.deleteContextTarget('domain');
    expect(r.ok).toBe(true);
    expect(r.ok && r.deletedPaths.sort()).toEqual(['domain/a.md', 'domain/b.pdf']);
    expect(fs.existsSync(path.join(ctxRoot(), 'domain'))).toBe(false);
    const deletes = kbEnqueueCalls.filter((c) => c.op === 'delete').map((c) => c.relPath).sort();
    expect(deletes).toEqual(['domain/a.md', 'domain/b.pdf']);
  });

  it('returns error on missing target', async () => {
    const c = await loadContexts();
    const r = c.deleteContextTarget('missing.md');
    expect(r.ok).toBe(false);
  });

  it('refuses to delete the Context root', async () => {
    const c = await loadContexts();
    const r = c.deleteContextTarget('');
    expect(r.ok).toBe(false);
    expect(r).toMatchObject({ code: 'E_CONTEXTS_ROOT' });
    expect(fs.existsSync(ctxRoot())).toBe(true);
  });

  it('refuses to touch _INDEX.md', async () => {
    writeFile('_INDEX.md', '# idx');
    const c = await loadContexts();
    const r = c.deleteContextTarget('_INDEX.md');
    expect(r.ok).toBe(false);
    expect((r as any).error).toContain('系统索引');
  });
});

describe('contexts › renameContextEntry', () => {
  it('keeps old-format cover and description with the renamed top-level library', async () => {
    writeFile('Original/note.md', '# body');
    const metadata = { description: 'Original details', cover: 'data:image/png;base64,AA==' };
    writeFile('.kb/lib-meta.json', JSON.stringify({ Original: metadata, Other: { description: 'Other library' } }));
    const c = await loadContexts();

    expect(c.renameContextEntry('Original', 'Renamed').ok).toBe(true);
    expect(c.getContextLibMeta(TEST_UID, 'Renamed')).toEqual(metadata);
    expect(JSON.parse(fs.readFileSync(path.join(ctxRoot(), '.kb/lib-meta.json'), 'utf8')))
      .toEqual({ Renamed: metadata, Other: { description: 'Other library' } });
  });

  it('renames a file and re-enqueues under new path', async () => {
    writeFile('old.md', '# body');
    const c = await loadContexts();
    const r = c.renameContextEntry('old.md', 'new.md');
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(path.join(ctxRoot(), 'new.md'), 'utf8')).toBe('# body');
    const ops = kbEnqueueCalls.map((c) => `${c.op}:${c.relPath}`).sort();
    expect(ops).toContain('delete:old.md');
    expect(ops).toContain('upsert:new.md');
  });

  it('refuses extension change to unsupported', async () => {
    writeFile('old.md', '# body');
    const c = await loadContexts();
    const r = c.renameContextEntry('old.md', 'new.exe');
    expect(r.ok).toBe(false);
  });

  it('allows extension change within allowed set (md → txt)', async () => {
    writeFile('old.md', 'hi');
    const c = await loadContexts();
    const r = c.renameContextEntry('old.md', 'new.txt');
    expect(r.ok).toBe(true);
    expect(fs.readFileSync(path.join(ctxRoot(), 'new.txt'), 'utf8')).toBe('hi');
  });

  it('refuses when destination already exists', async () => {
    writeFile('a.md', 'a');
    writeFile('b.md', 'b');
    const c = await loadContexts();
    const r = c.renameContextEntry('a.md', 'b.md');
    expect(r.ok).toBe(false);
  });

  it('moves a folder recursively and rejects moving it into itself', async () => {
    fs.mkdirSync(path.join(ctxRoot(), 'inbox/nested'), { recursive: true });
    fs.mkdirSync(path.join(ctxRoot(), 'archive'), { recursive: true });
    writeFile('inbox/nested/note.md', '# body');
    const c = await loadContexts();

    expect(c.renameContextEntry('inbox', 'inbox/nested/inbox').ok).toBe(false);
    expect(c.renameContextEntry('inbox', 'archive/inbox').ok).toBe(true);
    expect(fs.existsSync(path.join(ctxRoot(), 'inbox'))).toBe(false);
    expect(fs.readFileSync(path.join(ctxRoot(), 'archive/inbox/nested/note.md'), 'utf8')).toBe('# body');
  });
});

describe('contexts › copyContextEntryFromPath', () => {
  it('copies a folder recursively and re-enqueues the destination paths', async () => {
    writeFile('source/nested/note.md', '# body');
    fs.mkdirSync(path.join(ctxRoot(), 'archive'), { recursive: true });
    const c = await loadContexts();
    const source = c.resolveContextEntryAbsPath('source');
    kbEnqueueCalls.length = 0;

    const copied = c.copyContextEntryFromPath(source, 'archive/source');

    expect(copied).toMatchObject({ ok: true, fileCount: 1 });
    expect(fs.readFileSync(path.join(ctxRoot(), 'archive/source/nested/note.md'), 'utf8')).toBe('# body');
    expect(kbEnqueueCalls).toContainEqual(expect.objectContaining({ relPath: 'archive/source/nested/note.md', op: 'upsert' }));
  });

  it('does not overwrite an existing target', async () => {
    writeFile('source.md', 'source');
    writeFile('target.md', 'target');
    const c = await loadContexts();

    const copied = c.copyContextEntryFromPath(c.resolveContextEntryAbsPath('source.md'), 'target.md');

    expect(copied).toMatchObject({ ok: false, error: 'target_exists' });
    expect(fs.readFileSync(path.join(ctxRoot(), 'target.md'), 'utf8')).toBe('target');
  });

  it('does not recreate a destination folder that no longer exists', async () => {
    writeFile('source.md', 'source');
    const c = await loadContexts();

    const copied = c.copyContextEntryFromPath(c.resolveContextEntryAbsPath('source.md'), 'missing/source.md');

    expect(copied).toMatchObject({ ok: false, error: 'not_found' });
    expect(fs.existsSync(path.join(ctxRoot(), 'missing'))).toBe(false);
  });
});

describe('contexts › createContextDir', () => {
  it('creates a nested dir', async () => {
    const c = await loadContexts();
    const r = c.createContextDir('a/b/c');
    expect(r.ok).toBe(true);
    expect(fs.statSync(path.join(ctxRoot(), 'a/b/c')).isDirectory()).toBe(true);
  });

  it('is idempotent for existing dir', async () => {
    const c = await loadContexts();
    c.createContextDir('x');
    const r = c.createContextDir('x');
    expect(r.ok).toBe(true);
    expect((r as any).existed).toBe(true);
  });

  it('refuses when path exists as a file', async () => {
    writeFile('conflict.md', '');
    const c = await loadContexts();
    const r = c.createContextDir('conflict.md');
    expect(r.ok).toBe(false);
  });
});

describe('contexts › readContextFile', () => {
  it('returns content for an existing text file', async () => {
    writeFile('a.md', '# hello');
    const c = await loadContexts();
    const r = c.readContextFile('a.md');
    expect(r.ok).toBe(true);
    expect((r as any).content).toBe('# hello');
  });

  it('refuses to read binary files as text', async () => {
    writeFile('a.pdf', Buffer.from([0xff]));
    const c = await loadContexts();
    const r = c.readContextFile('a.pdf');
    expect(r.ok).toBe(false);
    expect((r as any).error).toMatch(/binary/);
  });

  it('returns error for missing file', async () => {
    const c = await loadContexts();
    const r = c.readContextFile('nope.md');
    expect(r.ok).toBe(false);
  });
});

describe('contexts › listContextsTree', () => {
  it('lists text + binary files, hides dotfiles + _INDEX.md', async () => {
    writeFile('a.md', '# a');
    writeFile('sub/b.pdf', 'PDF');
    writeFile('.kb/vector.db', 'bin');
    writeFile('_INDEX.md', '# idx');
    const c = await loadContexts();
    const tree = await c.listContextsTree();
    const top = tree.map((n) => n.name).sort();
    expect(top).toEqual(['sub', 'a.md'].sort());
    const sub = tree.find((n) => n.name === 'sub')!;
    expect(sub.mtime).toBe(fs.statSync(path.join(ctxRoot(), 'sub')).mtimeMs / 1000);
    expect((sub.children || []).map((n) => n.name)).toEqual(['b.pdf']);
  });

  it('can list an explicit user without changing the active user', async () => {
    const otherRoot = path.join(tmpDir, 'u2', 'cloud', 'contexts');
    fs.mkdirSync(otherRoot, { recursive: true });
    fs.writeFileSync(path.join(otherRoot, 'other.md'), '# other');
    writeFile('active.md', '# active');
    const c = await loadContexts();

    expect((await c.listContextsTreeForUser('u2')).map((node) => node.name)).toEqual(['other.md']);
    expect((await c.listContextsTree()).map((node) => node.name)).toEqual(['active.md']);
  });
});

describe('contexts › frontmatter helpers', () => {
  it('stripLegacyFrontmatter strips leading --- --- block', async () => {
    const c = await loadContexts();
    const body = '---\ntitle: x\n---\n# Real\ntext';
    expect(c.stripLegacyFrontmatter(body)).toBe('# Real\ntext');
  });

  it('firstHeading prefers H1 text, falls back to first non-empty line', async () => {
    const c = await loadContexts();
    expect(c.firstHeading('# My Title\nbody')).toBe('My Title');
    expect(c.firstHeading('\nfirst line\nsecond')).toBe('first line');
  });
});

describe('contexts › rebuildIndex', () => {
  it('writes root _INDEX.md with subdir counts + root files', async () => {
    writeFile('root.md', '# Root');
    writeFile('dom/a.md', '# A');
    writeFile('dom/b.md', '# B');
    const c = await loadContexts();
    c.rebuildIndex();
    const idx = fs.readFileSync(path.join(ctxRoot(), '_INDEX.md'), 'utf8');
    expect(idx).toContain('# 资料库索引');
    expect(idx).toContain('`dom/`');
    expect(idx).toContain('2 篇');
    expect(idx).toContain('root.md');
  });

  it('does NOT write per-subdir _INDEX.md (only root)', async () => {
    writeFile('dom/a.md', '# A');
    const c = await loadContexts();
    c.rebuildIndex();
    expect(fs.existsSync(path.join(ctxRoot(), 'dom', '_INDEX.md'))).toBe(false);
  });

  it('getContextIndexEntries returns flat list of all files', async () => {
    writeFile('a.md', '# A');
    writeFile('sub/b.md', '# B');
    writeFile('sub/c.pdf', 'PDF');
    const c = await loadContexts();
    const entries = await c.getContextIndexEntries();
    expect(entries.map((e) => e.path).sort()).toEqual(['a.md', 'sub/b.md', 'sub/c.pdf']);
  });

});

describe('contexts › resolveContextFileAbsPath (ask-commander attach uses this)', () => {
  it('resolves a valid relpath to an existing abs path; rejects traversal / hidden / missing', async () => {
    const c = await loadContexts();
    expect(c.writeContextFile('notes.md', 'hello').ok).toBe(true);

    const abs = c.resolveContextFileAbsPath('notes.md');
    expect(path.isAbsolute(abs)).toBe(true);
    expect(abs.endsWith(`${path.sep}notes.md`)).toBe(true);
    expect(fs.existsSync(abs)).toBe(true);

    expect(() => c.resolveContextFileAbsPath('../escape.md')).toThrow();   // traversal
    expect(() => c.resolveContextFileAbsPath('.kb/secret.md')).toThrow();  // hidden segment
    expect(() => c.resolveContextFileAbsPath('does-not-exist.md')).toThrow(); // mustExist
  });
});

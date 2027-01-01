import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import {
  cleanedFileName, classifyWriteResult, defaultAcceptedIds, groupCandidates,
  summarizeRows,
} from '../../src/renderer-next/src/components/KnowledgeTranscriptCorrection';

const span = (start: number) => ({ start, end: start + 4 });
const candidate = (overrides: Record<string, unknown> = {}) => ({
  entryRef: 'g-1', wrong: 'coxy', correct: 'Cogseed', action: 'replace',
  riskLevel: 'low', span: span(0), ...overrides,
});

describe('transcript correction aggregation', () => {
  it('aggregates spans by entry and keeps quoted rows read-only', () => {
    const rows = groupCandidates([
      candidate({ span: span(0) }),
      candidate({ span: span(12) }),
      candidate({ entryRef: 'g-2', span: span(30) }),
      candidate({ disposition: 'quoted_example', span: span(40) }),
      { wrong: 'dirty' },
    ]);
    expect(rows).toHaveLength(3);
    expect(rows[0].count).toBe(2);
    expect(rows.find(row => row.entryRef === 'g-1')?.spans).toHaveLength(2);
    expect(rows.some(row => row.quoted)).toBe(true);
  });

  it('never selects high-risk candidates by default', () => {
    const rows = groupCandidates([
      candidate(), candidate({ entryRef: 'g-high', riskLevel: 'high', span: span(8) }),
      candidate({ entryRef: 'g-quoted', disposition: 'quoted_example', span: span(16) }),
    ]);
    const selected = defaultAcceptedIds(rows);
    expect(selected).toEqual(['g-1']);
    const summary = summarizeRows(rows, new Set(selected));
    expect(summary).toEqual({ total: 3, selected: 1, spans: 3, pendingHigh: 1 });
  });

  it('uses legacy cleaned-copy naming and retries without overwriting', () => {
    expect(cleanedFileName('notes/meeting.md', '清理版')).toBe('notes/meeting-清理版.md');
    expect(cleanedFileName('meeting.txt')).toBe('meeting-cleaned.txt');
    expect(classifyWriteResult({ ok: false, code: 'duplicate_content', existingPath: 'meeting-清理版.md' }))
      .toEqual({ kind: 'duplicate', existingDir: '', existingPath: 'meeting-清理版.md' });
    expect(classifyWriteResult({ ok: false, error: '同名文件已存在' }).kind).toBe('retry');
  });

  it('reports scan completion from the response that just arrived', async () => {
    const source = await import('node:fs').then(fs => fs.readFileSync(
      'src/renderer-next/src/components/KnowledgeTranscriptCorrection.tsx', 'utf8'));
    expect(source).toMatch(/total: grouped\.length, spans: grouped\.reduce/);
    expect(source).not.toMatch(/total: summary\.total, spans: summary\.spans/);
  });

it('keeps correction actions while folding candidates into card hierarchy', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeTranscriptCorrection.tsx', 'utf8');
    expect(source).toContain('<SideCard title={t(\'rendererNext.kb.correctionCandidates\'');
    expect(source).toContain('data-kb-correction-candidates');
    expect(source).toContain('className="kb-card-list" data-kb-correction-rows');
    for (const key of ['data-kb-correction-scan', 'data-kb-correction-generate', 'data-kb-correction-save', 'data-kb-correction-revert']) {
      expect(source).toContain(key);
    }
    expect(source).toContain('className="kb-status-line" role="status"');
    expect(source).toContain('className="kb-status-line is-warning" role="alert"');
    for (const lang of ['zh', 'en', 'ja', 'pt']) {
      const dict = JSON.parse(readFileSync(`src/renderer/locales/${lang}.json`, 'utf8')) as Record<string, string>;
      expect(dict['rendererNext.kb.correctionCandidates']).toBeTruthy();
    }
  });

  it('keeps locale parity and exposes no transcript body in the correction panel source', () => {
    const source = readFileSync('src/renderer-next/src/components/KnowledgeTranscriptCorrection.tsx', 'utf8');
    expect(source).not.toMatch(/result\.content\.slice|transcriptText\.slice/);
    for (const lang of ['zh', 'en', 'ja', 'pt']) {
      const dict = JSON.parse(readFileSync(`src/renderer/locales/${lang}.json`, 'utf8')) as Record<string, string>;
      expect(dict['rendererNext.kb.correction']).toBeTruthy();
      expect(dict['rendererNext.kb.correctionScopeLimited']).toBeTruthy();
    }
  });
});

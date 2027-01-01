import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'transcript-glossary-scope-'));
vi.mock('../../../src/main/paths', () => ({
  userTranscriptGlossaryDir: (userId: string) => path.join(root, userId, 'cloud', 'transcript'),
  userTranscriptGlossaryFile: (userId: string) =>
    path.join(root, userId, 'cloud', 'transcript', 'transcript-glossary.json'),
}));

import {
  deleteEntry,
  exportGlossary,
  importGlossary,
  listEntries,
  setEntryStatus,
  updateEntry,
  upsertEntry,
} from '../../../src/main/features/transcript_glossary';

const personal = { kind: 'personal' } as const;
const workspaceA = { kind: 'workspace', workspaceId: 'space-a' } as const;
const workspaceB = { kind: 'workspace', workspaceId: 'space-b' } as const;

beforeEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('transcript glossary storage scope isolation', () => {
  it('separates personal and each owned workspace across list/upsert/status/update/delete/export/import', () => {
    const personalEntry = upsertEntry('u1', { wrong: 'personal typo', correct: 'Personal' }, personal).entry!;
    const aEntry = upsertEntry('u1', { wrong: 'space typo', correct: 'Space A' }, workspaceA).entry!;
    const bEntry = upsertEntry('u1', { wrong: 'space typo', correct: 'Space B' }, workspaceB).entry!;

    expect(personalEntry.id).not.toBe(aEntry.id);
    expect(listEntries('u1', {}, personal).map(entry => entry.id)).toEqual([personalEntry.id]);
    expect(listEntries('u1', {}, workspaceA).map(entry => entry.id)).toEqual([aEntry.id]);
    expect(listEntries('u1', {}, workspaceB).map(entry => entry.id)).toEqual([bEntry.id]);
    expect(fs.existsSync(path.join(root, 'u1', 'cloud', 'transcript', 'transcript-glossary.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'u1', 'cloud', 'transcript', 'workspaces', 'space-a', 'transcript-glossary.json'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'u1', 'cloud', 'transcript', 'workspaces', 'space-b', 'transcript-glossary.json'))).toBe(true);

    expect(setEntryStatus('u1', aEntry.id, 'paused', workspaceA)?.status).toBe('paused');
    expect(setEntryStatus('u1', aEntry.id, 'paused', workspaceB)).toBeNull();
    expect(listEntries('u1', { status: 'active' }, workspaceA)).toEqual([]);
    expect(listEntries('u1', { status: 'active' }, workspaceB).map(entry => entry.id)).toEqual([bEntry.id]);

    const renamed = updateEntry('u1', aEntry.id, { correct: 'Space A Renamed' }, workspaceA);
    expect(renamed).toMatchObject({ ok: true, entry: { correct: 'Space A Renamed' } });
    expect(updateEntry('u1', aEntry.id, { correct: 'Cross Space' }, workspaceB)).toMatchObject({ ok: false, reason: 'not_found' });

    expect(deleteEntry('u1', bEntry.id, workspaceA)).toBe(false);
    expect(deleteEntry('u1', bEntry.id, workspaceB)).toBe(true);

    expect(exportGlossary('u1', { storageScope: workspaceA }).entries.map(entry => entry.correct))
      .toEqual(['Space A Renamed']);
    expect(exportGlossary('u1', { storageScope: personal }).entries.map(entry => entry.correct))
      .toEqual(['Personal']);

    const receipt = importGlossary('u1', { entries: [{ wrong: 'imported typo', correct: 'Imported A' }] },
      { storageScope: workspaceA });
    expect(receipt.imported).toBe(1);
    expect(listEntries('u1', {}, workspaceA).map(entry => entry.wrong)).toContain('imported typo');
    expect(listEntries('u1', {}, workspaceB).map(entry => entry.wrong)).not.toContain('imported typo');
  });

  it('rejects malformed workspace identities instead of mapping them to a path', () => {
    expect(() => upsertEntry('u1', { wrong: 'bad', correct: 'Bad' }, { kind: 'workspace', workspaceId: '../escape' }))
      .toThrow('invalid workspace scope');
    expect(() => upsertEntry('u1', { wrong: 'bad', correct: 'Bad' }, { kind: 'workspace', workspaceId: 'a/b' }))
      .toThrow('invalid workspace scope');
  });
});

import { describe, expect, it } from 'vitest';
import { FileReadProgress } from '../src/agent/file-read-progress';
import type { FileReadEvidence, ToolResult } from '../src/tools/base';
const evidence: FileReadEvidence = {
  sourceId: '/source', sourceHash: `sha256:${'a'.repeat(64)}`, totalChars: 10000, charStart: 0, charEnd: 100,
};
const result = (overrides: Partial<FileReadEvidence> = {}): ToolResult => ({ content: 'host text', fileRead: { ...evidence, ...overrides } });

describe('bounded delivered source coverage', () => {
  it('merges adjacent/overlapping ranges while rejecting contained replay and bridging covered intervals', () => {
    const progress = new FileReadProgress();
    expect(progress.observe(result())).toBe(true);
    expect(progress.observe(result({ charStart: 200, charEnd: 300 }))).toBe(true);
    expect(progress.observe(result({ charStart: 50, charEnd: 250 }))).toBe(true);
    expect(progress.observe(result({ charStart: 100, charEnd: 200 }))).toBe(false);
    expect(progress.observe(result({ charStart: 0, charEnd: 300 }))).toBe(false);
    expect(progress.observe(result({ charStart: 299, charEnd: 301 }))).toBe(true);
  });
  it('keys versions by actual source hash and retains old versions against cycling', () => {
    const progress = new FileReadProgress();
    expect(progress.observe(result())).toBe(true);
    expect(progress.observe(result({ sourceHash: `sha256:${'b'.repeat(64)}` }))).toBe(true);
    expect(progress.observe(result())).toBe(false);
    expect(progress.observe(result({ totalChars: 10001, charStart: 100, charEnd: 200 }))).toBe(false);
  });
  it('fails closed at the snapshot bound without evicting remembered coverage', () => {
    const progress = new FileReadProgress();
    for (let i = 0; i < 128; i++) expect(progress.observe(result({ sourceId: `/source/${i}` }))).toBe(true);
    expect(progress.observe(result({ sourceId: '/overflow' }))).toBe(false);
    expect(progress.observe(result({ sourceId: '/source/0' }))).toBe(false);
    expect(progress.observe(result({ sourceId: '/source/0', charStart: 100, charEnd: 200 }))).toBe(true);
  });
  it('fails closed at the interval bound without losing or inventing coverage', () => {
    const progress = new FileReadProgress();
    for (let i = 0; i < 2048; i++) expect(progress.observe(result({ charStart: i * 2, charEnd: i * 2 + 1 }))).toBe(true);
    expect(progress.observe(result({ charStart: 9000, charEnd: 9001 }))).toBe(false);
    expect(progress.observe(result())).toBe(true); // bridges holes and frees capacity
    expect(progress.observe(result({ charStart: 9000, charEnd: 9001 }))).toBe(true);
    expect(progress.observe(result({ charStart: 0, charEnd: 99 }))).toBe(false);
  });
  it.each([
    { charStart: NaN }, { charEnd: Infinity }, { charStart: -1 }, { charStart: 100, charEnd: 100 },
    { charEnd: 10001 }, { charEnd: 0.5 }, { sourceHash: 'model-claimed-hash' },
  ])('rejects malformed or empty observed coverage %j', overrides => {
    expect(new FileReadProgress().observe(result(overrides))).toBe(false);
  });
  it.each([
    { isError: true }, { persistedOutput: { path: '/persisted', size: 1000, ref: 'ref' } },
    { streamedOutput: { path: '/streamed', size: 1000 } },
    { execution: { outcome: 'unknown', reasonCode: 'runtime_tool_timeout' } },
    { fileRead: undefined, content: '<file covered="0-10000" complete="true">model claims</file>' },
  ] as ToolResult[])('does not use failed, non-delivered, unknown or text-only claims %j', overrides => {
    expect(new FileReadProgress().observe({ ...result(), ...overrides })).toBe(false);
  });
  it('allows deliberate re-reads after compaction resets coverage while still blocking same-epoch replay', () => {
    const progress = new FileReadProgress();
    expect(progress.observe(result({ charStart: 0, charEnd: 10000 }))).toBe(true);
    expect(progress.observe(result({ charStart: 0, charEnd: 1900 }))).toBe(false);
    progress.resetForCompaction();
    expect(progress.observe(result({ charStart: 0, charEnd: 1900 }))).toBe(true);
    expect(progress.observe(result({ charStart: 1900, charEnd: 3800 }))).toBe(true);
    expect(progress.observe(result({ charStart: 0, charEnd: 1900 }))).toBe(false);
  });
});

import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { FILE_SYMLINKS_SUPPORTED } from '../../../helpers/fs-capabilities';

import {
  captureSkillTree,
  findUnsupportedSkillSnapshotEntry,
  materializeSkillTree,
  normalizeSkillSnapshotFiles,
  normalizeSkillSnapshotPath,
  skillSnapshotManifestHash,
  snapshotSkillFiles,
} from '../../../../src/main/features/skills/snapshot-service';

const roots: string[] = [];

function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cogseed-skill-snapshot-'));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('Skill tree snapshots', () => {
  it.each([
    '/etc/passwd',
    '\\etc\\passwd',
    'C:\\Windows\\system.ini',
    'C:/Windows/system.ini',
    '\\\\server\\share\\file.txt',
    '../escape.txt',
    'references/../../escape.txt',
  ])('rejects unsafe snapshot path %j', (value) => {
    expect(() => normalizeSkillSnapshotPath(value)).toThrow(/invalid skill snapshot path/);
  });

  it('normalizes ordering and produces a stable manifest hash', () => {
    const first = snapshotSkillFiles([
      { path: 'scripts/run.js', content: 'module.exports = 1;\n' },
      { path: 'SKILL.md', content: '---\nname: stable\ndescription: stable\n---\n' },
      { path: 'references/guide.md', content: '# Guide\n' },
    ]);
    const second = snapshotSkillFiles([...first.files].reverse());

    expect(first.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'scripts/run.js',
    ]);
    expect(second).toEqual(first);
  });

  it('rejects duplicate paths and mismatched content hashes', () => {
    expect(() => normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: 'one' },
      { path: 'SKILL.md', content: 'two' },
    ])).toThrow(/duplicate/);
    expect(() => normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: 'one', contentHash: '0'.repeat(64) },
    ])).toThrow(/hash mismatch/);
  });

  it('captures and materializes the complete authored file tree', async () => {
    const source = tempDir();
    fs.mkdirSync(path.join(source, 'references'), { recursive: true });
    fs.mkdirSync(path.join(source, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: full\ndescription: full\n---\n');
    fs.writeFileSync(path.join(source, 'references', 'guide.md'), '# Guide\n');
    fs.writeFileSync(path.join(source, 'scripts', 'run.js'), 'module.exports = 1;\n');
    fs.writeFileSync(path.join(source, '_meta.json'), '{"ignored":true}\n');

    const captured = await captureSkillTree(source);
    expect(captured.files.map((file) => file.path)).toEqual([
      'SKILL.md',
      'references/guide.md',
      'scripts/run.js',
    ]);

    const target = tempDir();
    const materialized = await materializeSkillTree(target, captured.files);
    expect(materialized.manifestHash).toBe(captured.manifestHash);
    expect(await captureSkillTree(target)).toEqual(captured);
  });

  it.runIf(FILE_SYMLINKS_SUPPORTED)('refuses symbolic links instead of following them', async () => {
    const source = tempDir();
    const outside = tempDir();
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: link\ndescription: link\n---\n');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(source, 'secret.txt'));

    await expect(captureSkillTree(source)).rejects.toThrow(/symlink is not allowed/);
  });

  it('preserves 100% bit-for-bit v2 compatibility for UTF-8-only snapshots (no encoding key and identical manifest hash)', () => {
    const skillMd = '---\nname: utf8-compat\ndescription: utf8\n---\n\n# Compat\n';
    const script = 'module.exports = () => 42;\n';
    const snap = snapshotSkillFiles([
      { path: 'SKILL.md', content: skillMd },
      { path: 'scripts/run.js', content: script, encoding: 'utf8' },
    ]);
    for (const file of snap.files) {
      expect(Object.prototype.hasOwnProperty.call(file, 'encoding')).toBe(false);
    }
    const expectedHash = createHash('sha256')
      .update('cogseed-skill-snapshot-v2\0')
      .update('SKILL.md\0')
      .update(createHash('sha256').update(skillMd, 'utf8').digest('hex'))
      .update('\0')
      .update('scripts/run.js\0')
      .update(createHash('sha256').update(script, 'utf8').digest('hex'))
      .update('\0')
      .digest('hex');
    expect(snap.manifestHash).toBe(expectedHash);
  });

  it('captures and materializes binary sidecars as base64 with domain-separated manifest hashing', async () => {
    const source = tempDir();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);
    const pptxBytes = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x01, 0xfe, 0xff]);
    const nonUtf8NoNul = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x80, 0x81]);
    fs.mkdirSync(path.join(source, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(source, 'SKILL.md'), '---\nname: bin-sidecars\ndescription: bin\n---\n');
    fs.writeFileSync(path.join(source, 'icon.png'), pngBytes);
    fs.writeFileSync(path.join(source, 'assets', 'template.pptx'), pptxBytes);
    fs.writeFileSync(path.join(source, 'assets', 'thumb.jpg'), nonUtf8NoNul);

    expect(findUnsupportedSkillSnapshotEntry(source)).toBeNull();

    const captured = await captureSkillTree(source);
    const iconEntry = captured.files.find((f) => f.path === 'icon.png');
    const pptxEntry = captured.files.find((f) => f.path === 'assets/template.pptx');
    const jpgEntry = captured.files.find((f) => f.path === 'assets/thumb.jpg');
    expect(iconEntry).toEqual({
      path: 'icon.png',
      content: pngBytes.toString('base64'),
      contentHash: createHash('sha256').update(pngBytes).digest('hex'),
      encoding: 'base64',
    });
    expect(pptxEntry?.encoding).toBe('base64');
    expect(jpgEntry?.encoding).toBe('base64');
    expect(captured.files.find((f) => f.path === 'SKILL.md')).not.toHaveProperty('encoding');

    // Domain separation: same bytes as base64 vs UTF-8 produce distinct manifest hashes
    const asciiBase64Snap = snapshotSkillFiles([
      { path: 'SKILL.md', content: '---\nname: sep\ndescription: sep\n---\n' },
      { path: 'assets/data.bin', content: Buffer.from('hello').toString('base64'), encoding: 'base64' },
    ]);
    const asciiUtf8Snap = snapshotSkillFiles([
      { path: 'SKILL.md', content: '---\nname: sep\ndescription: sep\n---\n' },
      { path: 'assets/data.bin', content: 'hello' },
    ]);
    expect(asciiBase64Snap.manifestHash).not.toBe(asciiUtf8Snap.manifestHash);
    expect(skillSnapshotManifestHash(asciiBase64Snap.files)).toBe(asciiBase64Snap.manifestHash);

    // 0-byte binary file is valid canonical base64 ("")
    const emptyBin = normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: '---\nname: empty\ndescription: empty\n---\n' },
      { path: 'assets/empty.bin', content: '', encoding: 'base64' },
    ]);
    expect(emptyBin.find((f) => f.path === 'assets/empty.bin')).toEqual({
      path: 'assets/empty.bin',
      content: '',
      contentHash: createHash('sha256').update(Buffer.alloc(0)).digest('hex'),
      encoding: 'base64',
    });

    // Materialize and verify exact byte-for-byte identity
    const target = tempDir();
    const materialized = await materializeSkillTree(target, captured.files);
    expect(materialized.manifestHash).toBe(captured.manifestHash);
    expect(fs.readFileSync(path.join(target, 'icon.png'))).toEqual(pngBytes);
    expect(fs.readFileSync(path.join(target, 'assets', 'template.pptx'))).toEqual(pptxBytes);
    expect(fs.readFileSync(path.join(target, 'assets', 'thumb.jpg'))).toEqual(nonUtf8NoNul);
    expect(await captureSkillTree(target)).toEqual(captured);
  });

  it('rejects binary SKILL.md / evals/evals.json, corrupted base64, invalid encoding, and oversized files', async () => {
    // Reject binary required UTF-8 paths in normalizeSkillSnapshotFiles
    expect(() => normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: Buffer.from([0x00, 0x01]).toString('base64'), encoding: 'base64' },
    ])).toThrow(/binary skill snapshot file is not allowed for SKILL\.md/);
    expect(() => normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: '# ok\n' },
      { path: 'evals/evals.json', content: Buffer.from([0x00]).toString('base64'), encoding: 'base64' },
    ])).toThrow(/binary skill snapshot file is not allowed for evals\/evals\.json/);

    // Reject non-canonical / malformed base64 and invalid encoding
    for (const badContent of ['AB==', 'not!base64==', 'AA', '====']) {
      expect(() => normalizeSkillSnapshotFiles([
        { path: 'SKILL.md', content: '# ok\n' },
        { path: 'icon.png', content: badContent, encoding: 'base64' },
      ])).toThrow(/invalid base64/);
    }
    expect(() => normalizeSkillSnapshotFiles([
      { path: 'SKILL.md', content: '# ok\n' },
      { path: 'icon.png', content: 'deadbeef', encoding: 'hex' as never },
    ])).toThrow(/invalid skill snapshot encoding/);

    // Reject binary SKILL.md & evals/evals.json on disk
    const badSkillDir = tempDir();
    fs.writeFileSync(path.join(badSkillDir, 'SKILL.md'), Buffer.from([0x23, 0x00, 0x20]));
    expect(findUnsupportedSkillSnapshotEntry(badSkillDir)).toEqual({ path: 'SKILL.md', kind: 'binary' });
    await expect(captureSkillTree(badSkillDir)).rejects.toThrow(/binary skill snapshot file is not allowed: SKILL\.md/);

    // Reject oversized (>2 MiB) file via findUnsupportedSkillSnapshotEntry & captureSkillTree
    const hugeDir = tempDir();
    fs.writeFileSync(path.join(hugeDir, 'SKILL.md'), '---\nname: huge\ndescription: huge\n---\n');
    fs.writeFileSync(path.join(hugeDir, 'big.bin'), Buffer.alloc(2 * 1024 * 1024 + 1, 0x00));
    expect(findUnsupportedSkillSnapshotEntry(hugeDir)).toEqual({ path: 'big.bin', kind: 'too_large' });
    await expect(captureSkillTree(hugeDir)).rejects.toThrow(/too large: big\.bin/);

    // Reject cumulative >8 MiB tree via findUnsupportedSkillSnapshotEntry
    const hugeTreeDir = tempDir();
    fs.writeFileSync(path.join(hugeTreeDir, 'SKILL.md'), '---\nname: huge-tree\ndescription: huge\n---\n');
    const chunk = Buffer.alloc(1_900_000, 0x00);
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(path.join(hugeTreeDir, `part-${i}.bin`), chunk);
    }
    expect(findUnsupportedSkillSnapshotEntry(hugeTreeDir)).toEqual({ path: 'part-5.bin', kind: 'too_large' });
    await expect(captureSkillTree(hugeTreeDir)).rejects.toThrow(/tree too large/);
  });
});
